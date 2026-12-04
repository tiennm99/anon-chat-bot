// Joining and leaving the anonymous group: /start and /stop, and the
// active-member gate other commands use. No SDK import: the database, the
// reply sender, the clock and the hooks for notices and the backlog are
// injected, so the caller decides how each Bot API call is paid for.

import { MAX_ACTIVE_MEMBERS } from './config.js';
import { assign, nicknameKey } from './nickname.js';
import {
  getMember,
  insertMember,
  nicknameHolder,
  reactivateMember,
  recordError,
  setMemberStatus,
} from './store.js';

/** @typedef {import('./store.js').Db} Db */
/** @typedef {import('./store.js').Member} Member */

/**
 * Which change a notice announces to the other members.
 * @typedef {'joined' | 'returned' | 'left'} NoticeKind
 */

/**
 * Queues a notice about `member` for every other active member. It writes to
 * the database only and makes no Bot API call.
 * @callback EnqueueNotice
 * @param {Member} member the member the notice is about, as just stored
 * @param {NoticeKind} kind
 * @returns {Promise<void>}
 */

/**
 * Sends one HTML reply to the user's private chat; throws on failure.
 * @callback Reply
 * @param {string} html text with HTML markup; dynamic parts already escaped
 * @returns {Promise<void>}
 */

/**
 * Sends the backlog of recent messages to a member who just joined.
 * @callback SendBacklog
 * @param {Member} member
 * @returns {Promise<void>}
 */

/**
 * What the /start and /stop flows need.
 * @typedef {object} MemberDeps
 * @property {Db} db
 * @property {Reply} reply
 * @property {EnqueueNotice} enqueueNotice
 * @property {SendBacklog} sendBacklog
 * @property {number} now unix seconds
 * @property {number} ownerId the owner's user id, 0 when unset
 * @property {() => number} [rand] returns a number in [0, 1)
 */

export const MSG_REMOVED = 'You were removed from the group.';
export const MSG_NOT_JOINED = 'Send /start to join.';
export const MSG_LEFT = 'You left. Send /start to join again.';
export const MSG_WELCOME_BACK = 'Welcome back to the group.';
export const MSG_FULL = `The group is full (${MAX_ACTIVE_MEMBERS} members). For a bigger anonymous `
  + 'chat, use a private Telegram group where every member is an admin with "Remain '
  + 'anonymous" on, so no one\'s identity is shown.';
export const MSG_NO_NICKNAME = 'Could not pick a nickname for you. Try again later.';

/** Most characters of a Telegram name kept for the owner. */
const TG_NAME_MAX = 200;

/**
 * Escapes text for Telegram's HTML parse mode.
 * @param {string} s
 * @returns {string}
 */
export function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Returns a member's nickname as HTML: the avatar, then the name in bold.
 * @param {{ emoji?: string | null, nickname: string }} member
 * @returns {string}
 */
export function nicknameHtml({ emoji, nickname }) {
  const name = `<b>${escapeHtml(nickname)}</b>`;
  return emoji ? `${escapeHtml(emoji)} ${name}` : name;
}

/**
 * Returns the Telegram name shown to the owner: first and last name, then
 * the `@username`, as `Ann Lee @ann`. Null when the user has none of them.
 * @param {{ first_name?: string, last_name?: string, username?: string }} user
 * @returns {string | null}
 */
export function tgName(user) {
  const parts = [user.first_name, user.last_name]
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter((p) => p !== '');
  if (typeof user.username === 'string' && user.username !== '') parts.push(`@${user.username}`);
  if (parts.length === 0) return null;
  // Cut by code points so an emoji's surrogate pair is never split.
  return Array.from(parts.join(' ')).slice(0, TG_NAME_MAX).join('');
}

/**
 * The member commands, for /help and the join message.
 * @returns {string}
 */
export function helpText() {
  return [
    '/messages: show the latest messages',
    '/nickname: show your nickname',
    '/newnickname: pick another random nickname',
    '/stop: leave the group',
    '/help: list the commands',
  ].join('\n');
}

/**
 * The reply to the /start that joined the group.
 * @param {Member} member
 * @returns {string}
 */
export function introText(member) {
  return `👋 Welcome to the anonymous group. You are ${nicknameHtml(member)}.\n\n`
    + 'Text and files you send here go to every other member under this nickname '
    + 'instead of your name.\n\n'
    + 'It is not fully anonymous: <b>the owner can see who sent each message</b>, and what '
    + 'you write or send (text, file names, file metadata such as a photo\'s location, '
    + 'photos, captions) can still identify you.\n\n'
    + helpText();
}

/**
 * Reads a member and checks they may use member commands.
 * @param {Db} db
 * @param {number} userId
 * @returns {Promise<{ member: Member } | { member: null, reason: string }>}
 *   the active member, or the reply that says why not
 */
export async function activeMember(db, userId) {
  const member = await getMember(db, userId);
  if (member?.status === 'active') return { member };
  return { member: null, reason: member?.status === 'banned' ? MSG_REMOVED : MSG_NOT_JOINED };
}

/**
 * Handles /start: joins a new user under a random nickname, brings back a
 * stopped or blocked member, and lists the commands to an active one. Joining
 * and returning respect the member cap; the owner is exempt.
 * @param {MemberDeps} deps
 * @param {number} userId
 * @param {string | null} name the user's Telegram name, see {@link tgName}
 * @returns {Promise<void>}
 */
export async function start(deps, userId, name) {
  const existing = await getMember(deps.db, userId);
  if (existing) {
    await rejoin(deps, existing);
    return;
  }
  await join(deps, userId, name);
}

/**
 * Handles /stop from an active member: they leave, the others are told, and
 * the reply says how to come back. Anyone else gets the gate's reply.
 * @param {MemberDeps} deps
 * @param {number} userId
 * @returns {Promise<void>}
 */
export async function stop(deps, userId) {
  const gate = await activeMember(deps.db, userId);
  if (!gate.member) {
    await deps.reply(gate.reason);
    return;
  }
  const left = await setMemberStatus(deps.db, userId, ['active'], 'stopped', deps.now);
  if (left) await deps.enqueueNotice(left, 'left');
  await deps.reply(MSG_LEFT);
}

/**
 * Marks a member who blocked the bot. When they were active, the others are
 * told they left.
 * @param {Pick<MemberDeps, 'db' | 'enqueueNotice' | 'now'>} deps
 * @param {number} userId
 * @returns {Promise<boolean>} true when an active member was marked blocked
 */
export async function blocked(deps, userId) {
  const member = await setMemberStatus(deps.db, userId, ['active'], 'blocked', deps.now);
  if (!member) return false;
  await deps.enqueueNotice(member, 'left');
  return true;
}

/**
 * Returns the cap rule for the injected owner.
 * @param {MemberDeps} deps
 * @returns {import('./store.js').CapRule}
 */
function capRule(deps) {
  return { ownerId: deps.ownerId, cap: MAX_ACTIVE_MEMBERS };
}

/**
 * Adds a new member under the first free random nickname. A concurrent
 * /start that created the row first is answered as a returning member.
 * @param {MemberDeps} deps
 * @param {number} userId
 * @param {string | null} name
 * @returns {Promise<void>}
 */
async function join(deps, userId, name) {
  const { db, now } = deps;
  const rule = capRule(deps);
  /** @type {import('./nickname.js').AssignResult<{ joined?: Member, existing?: Member, full?: true }> | null} */
  const result = await assign(async (candidate) => {
    const key = nicknameKey(candidate.name);
    const joined = await insertMember(db, {
      userId,
      nickname: candidate.name,
      emoji: candidate.emoji,
      nicknameKey: key,
      tgName: name,
    }, now, rule);
    if (joined) return { status: 'ok', value: { joined } };
    const existing = await getMember(db, userId);
    if (existing) return { status: 'stop', value: { existing } };
    if ((await nicknameHolder(db, key)) !== null) return { status: 'taken' };
    return { status: 'stop', value: { full: true } };
  }, deps.rand);

  if (!result) {
    await recordError(db, 'nickname_exhausted', 'join', now);
    await deps.reply(MSG_NO_NICKNAME);
    return;
  }
  const { joined, existing } = result.value ?? {};
  if (existing) {
    await rejoin(deps, existing);
    return;
  }
  if (!joined) {
    await deps.reply(MSG_FULL);
    return;
  }
  // Queue the notice first: the membership change is already stored, so the
  // others hear of it even if a reply below fails.
  await deps.enqueueNotice(joined, 'joined');
  await deps.reply(introText(joined));
  await deps.sendBacklog(joined);
}

/**
 * Answers /start from a user who already has a member row.
 * @param {MemberDeps} deps
 * @param {Member} member
 * @returns {Promise<void>}
 */
async function rejoin(deps, member) {
  if (member.status === 'banned') {
    await deps.reply(MSG_REMOVED);
    return;
  }
  if (member.status === 'active') {
    await deps.reply(helpText());
    return;
  }
  const back = await reactivateMember(deps.db, member.userId, deps.now, capRule(deps));
  if (back) {
    await deps.enqueueNotice(back, 'returned');
    await deps.reply(`${MSG_WELCOME_BACK}\n\n${helpText()}`);
    return;
  }
  // Nothing changed: the status moved since it was read, or the group is full.
  const current = await getMember(deps.db, member.userId);
  if (current?.status === 'banned') await deps.reply(MSG_REMOVED);
  else if (current?.status === 'active') await deps.reply(helpText());
  else await deps.reply(MSG_FULL);
}
