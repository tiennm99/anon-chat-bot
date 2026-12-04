// Joining and leaving the anonymous group: /start and /stop, and the
// active-member gate other commands use. No SDK import: the database, the
// reply sender, the clock and the hooks for notices and the backlog are
// injected, so the caller decides how each Bot API call is paid for.

import { helpText } from './commands.js';
import { HISTORY_KEEP, MAX_ACTIVE_MEMBERS, RENAMES_PER_DAY } from './config.js';
import { assign, nicknameKey } from './nickname.js';
import {
  getMember,
  insertMember,
  nicknameHolder,
  reactivateMember,
  recordError,
  renameMember,
  setMemberStatus,
} from './store.js';
import { localMidnight, localStamp } from './time.js';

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
 * Sends one HTML reply to the user's private chat. Resolves false, sending
 * nothing, when the invocation may send no more; throws on a failed send.
 * @callback Reply
 * @param {string} html text with HTML markup; dynamic parts already escaped
 * @returns {Promise<boolean>} true when sent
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
    + helpText(false);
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
    await deps.reply(helpText(isOwner(deps, member.userId)));
    return;
  }
  const back = await reactivateMember(deps.db, member.userId, deps.now, capRule(deps));
  if (back) {
    await deps.enqueueNotice(back, 'returned');
    await deps.reply(`${MSG_WELCOME_BACK}\n\n${helpText(isOwner(deps, member.userId))}`);
    return;
  }
  // Nothing changed: the status moved since it was read, or the group is full.
  const current = await getMember(deps.db, member.userId);
  if (current?.status === 'banned') await deps.reply(MSG_REMOVED);
  else if (current?.status === 'active') await deps.reply(helpText(isOwner(deps, member.userId)));
  else await deps.reply(MSG_FULL);
}

/**
 * Tells whether a user is the owner.
 * @param {{ ownerId: number }} deps
 * @param {number} userId
 * @returns {boolean}
 */
export function isOwner(deps, userId) {
  return deps.ownerId > 0 && userId === deps.ownerId;
}

export const MSG_RENAME_FAILED = 'Could not change your nickname. Try again later.';

/**
 * One past nickname, as kept in a member's history.
 * @typedef {object} PastNickname
 * @property {string} name
 * @property {string} emoji "" when there was none
 * @property {string} key
 * @property {number} from unix seconds the name was taken
 * @property {number} to unix seconds the name was dropped
 * @property {RenameBy} by who dropped it; entries from before this was
 *   recorded count as the member's own
 */

/**
 * Who made a rename: the member with /newnickname, or the owner with
 * /setnickname. Only the member's own renames count against the daily limit.
 * @typedef {'self' | 'owner'} RenameBy
 */

/**
 * Parses a member's stored history, dropping malformed entries.
 * @param {Member} member
 * @returns {PastNickname[]} oldest first
 */
export function pastNicknames(member) {
  let list;
  try {
    list = JSON.parse(member.history);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((e) => e && typeof e.name === 'string' && Number.isFinite(e.from) && Number.isFinite(e.to))
    .map((e) => ({
      name: e.name,
      emoji: typeof e.emoji === 'string' ? e.emoji : '',
      key: typeof e.key === 'string' ? e.key : nicknameKey(e.name),
      from: e.from,
      to: e.to,
      by: e.by === 'owner' ? 'owner' : 'self',
    }));
}

/**
 * Returns the history after a rename at `now`: the current name appended,
 * the newest {@link HISTORY_KEEP} kept.
 * @param {Member} member
 * @param {number} now unix seconds
 * @param {RenameBy} by
 * @returns {string} JSON
 */
function historyAfterRename(member, now, by) {
  const list = pastNicknames(member);
  list.push({
    name: member.nickname,
    emoji: member.emoji,
    key: member.nicknameKey,
    from: member.nicknameAt,
    to: now,
    by,
  });
  return JSON.stringify(list.slice(-HISTORY_KEEP));
}

/**
 * What one rename attempt did: `ok` with the new row, `stale` with the
 * re-read row when it changed since it was read (null when it is gone),
 * or `taken` when another member holds the new key.
 * @typedef {{ status: 'ok', member: Member } | { status: 'stale', member: Member | null }
 *   | { status: 'taken' }} RenameOutcome
 */

/**
 * Renames a member read at `member.rev`, in one compare-and-set statement.
 * @param {Db} db
 * @param {Member} member as read
 * @param {{ nickname: string, emoji: string }} next
 * @param {number} now unix seconds
 * @param {RenameBy} [by] who renames; the member by default
 * @returns {Promise<RenameOutcome>}
 */
export async function renameTo(db, member, next, now, by = 'self') {
  const row = await renameMember(db, member.userId, member.rev, {
    nickname: next.nickname,
    emoji: next.emoji,
    nicknameKey: nicknameKey(next.nickname),
  }, historyAfterRename(member, now, by), now);
  if (row) return { status: 'ok', member: row };
  const fresh = await getMember(db, member.userId);
  if (!fresh || fresh.rev !== member.rev) return { status: 'stale', member: fresh };
  return { status: 'taken' };
}

/**
 * Handles /nickname from an active member.
 * @param {MemberDeps} deps
 * @param {Member} member
 * @returns {Promise<void>}
 */
export async function showNickname(deps, member) {
  const hint = isOwner(deps, member.userId)
    ? '/newnickname picks a new random one; /setnickname [emoji] [name] sets yours.'
    : `/newnickname picks a new random one, up to ${RENAMES_PER_DAY} times a day.`;
  await deps.reply(`You are ${nicknameHtml(member)}. ${hint}`);
}

/**
 * Handles /newnickname from an active member: a new random nickname, at most
 * {@link RENAMES_PER_DAY} a local day for anyone but the owner, counted from
 * the member's own renames in the kept history.
 * @param {MemberDeps} deps
 * @param {Member} member
 * @param {string} args text after the command
 * @returns {Promise<void>}
 */
export async function newNickname(deps, member, args) {
  const owner = isOwner(deps, member.userId);
  if (args !== '') {
    const hint = owner ? ' /setnickname [emoji] [name] sets yours.' : '';
    await deps.reply(`/newnickname takes no name: it picks a random one.${hint}`);
    return;
  }
  const { db, now } = deps;
  const midnight = localMidnight(now);
  let current = member;
  // A second round only when the row changed under the first.
  for (let round = 0; round < 2; round += 1) {
    if (!owner && pastNicknames(current).filter((p) => p.by === 'self' && p.to >= midnight).length >= RENAMES_PER_DAY) {
      const next = localStamp(midnight + 86400);
      await deps.reply(`You changed your nickname ${RENAMES_PER_DAY} times today. `
        + `You can change it again at ${next.time} ${next.day}/${next.month}.`);
      return;
    }
    const from = current;
    /** @type {Member | null} */
    let stale = null;
    /** @type {import('./nickname.js').AssignResult<Member> | null} */
    const result = await assign(async (candidate) => {
      if (nicknameKey(candidate.name) === from.nicknameKey) return { status: 'taken' };
      const outcome = await renameTo(db, from, { nickname: candidate.name, emoji: candidate.emoji }, now);
      if (outcome.status === 'ok') return { status: 'ok', value: outcome.member };
      if (outcome.status === 'stale') {
        stale = outcome.member;
        return { status: 'stop' };
      }
      return { status: 'taken' };
    }, deps.rand);

    if (!result) {
      await recordError(db, 'nickname_exhausted', 'rename', now);
      break;
    }
    if (result.status === 'ok' && result.value) {
      await deps.reply(`You are now ${nicknameHtml(result.value)}. Old messages show the new name.`);
      return;
    }
    const fresh = /** @type {Member | null} */ (stale);
    if (fresh?.status !== 'active') {
      await deps.reply(fresh?.status === 'banned' ? MSG_REMOVED : MSG_NOT_JOINED);
      return;
    }
    current = fresh;
  }
  await deps.reply(MSG_RENAME_FAILED);
}

/**
 * Handles /help: the command list, the owner's commands for the owner, and
 * how to join for anyone who is not an active member.
 * @param {MemberDeps} deps
 * @param {number} userId
 * @returns {Promise<void>}
 */
export async function help(deps, userId) {
  const gate = await activeMember(deps.db, userId);
  const list = helpText(isOwner(deps, userId));
  await deps.reply(gate.member ? list : `${gate.reason}\n\n${list}`);
}
