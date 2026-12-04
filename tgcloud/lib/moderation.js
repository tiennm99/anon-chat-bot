// The owner's commands on members: /whois, /ban, /unban and /setnickname.
// The handler calls them only for the owner. No SDK import: the database and
// the senders are injected.

import {
  escapeHtml,
  isOwner,
  MSG_REMOVED,
  MSG_RENAME_FAILED,
  nicknameHtml,
  pastNicknames,
  renameTo,
} from './members.js';
import { display, MAX_NAME_BYTES, nicknameKey, split, validate } from './nickname.js';
import { packPages } from './render.js';
import { getMember, listMembers, nicknameHolder, setMemberStatus } from './store.js';
import { localStamp } from './time.js';

/** @typedef {import('./store.js').Member} Member */

/**
 * What the owner's commands need.
 * @typedef {object} ModerationDeps
 * @property {import('./store.js').Db} db
 * @property {number} now unix seconds
 * @property {number} ownerId
 * @property {import('./members.js').Reply} reply sends to the owner's chat
 * @property {(chatId: number, html: string) => Promise<boolean>} send sends to any
 *   private chat; resolves false when nothing more may be sent, throws on failure
 * @property {(member: Member, kind: import('./members.js').NoticeKind) => Promise<void>} enqueueNotice
 */

export const MSG_UNBANNED = 'You can rejoin the group with /start.';

const SETNICKNAME_USAGE = 'Usage: /setnickname [emoji] [name] sets yours; '
  + '/setnickname &lt;nickname&gt; | [emoji] [name] sets that member\'s.';

/** Pages a /whois reply may take; the call budget bounds it further. */
const WHOIS_MAX_PAGES = 20;

/**
 * Formats a moment for /whois: dd/MM/yyyy HH:MM, local time.
 * @param {number} at unix seconds
 * @returns {string}
 */
function heldTime(at) {
  const t = localStamp(at);
  return `${t.day}/${t.month}/${t.year} ${t.time}`;
}

/**
 * Sends a message to a member, best-effort: a failure is swallowed, since
 * the change it reports is already stored.
 * @param {ModerationDeps} deps
 * @param {number} userId
 * @param {string} html
 * @returns {Promise<void>}
 */
async function tell(deps, userId, html) {
  try {
    await deps.send(userId, html);
  } catch {
    // The member may have blocked the bot; the owner's reply still goes out.
  }
}

/**
 * Sends HTML items to the owner, packed into as few messages as fit.
 * @param {ModerationDeps} deps
 * @param {string[]} items
 * @returns {Promise<void>}
 */
async function replyPacked(deps, items) {
  for (const page of packPages(items, WHOIS_MAX_PAGES)) {
    if (!(await deps.reply(page))) return;
  }
}

/**
 * Finds the member who holds a nickname now, or tells the owner there is none.
 * @param {ModerationDeps} deps
 * @param {string} name
 * @returns {Promise<Member | null>}
 */
async function currentHolder(deps, name) {
  const holder = await nicknameHolder(deps.db, nicknameKey(name));
  const member = holder === null ? null : await getMember(deps.db, holder);
  if (!member) {
    await deps.reply(`No member is called <b>${escapeHtml(name)}</b> now. /whois also finds past names.`);
  }
  return member;
}

/**
 * The lines under a member in /whois: Telegram name, id, status.
 * @param {Member} member
 * @returns {string}
 */
function whoLine(member) {
  const tg = member.tgName ? escapeHtml(member.tgName) : '<i>no Telegram name</i>';
  return `${tg} · ID <code>${member.userId}</code> · ${member.status}`;
}

/**
 * The member's past nicknames, newest first, one per line; "" when none.
 * @param {Member} member
 * @returns {string}
 */
function pastLines(member) {
  return pastNicknames(member)
    .reverse()
    .map((p) => `\n↳ ${escapeHtml(display(p))}`)
    .join('');
}

/**
 * Handles /whois: with a nickname, everyone who holds or held it (current
 * key or a kept past key), in the order they took it; alone, every member in
 * the order they joined.
 * @param {ModerationDeps} deps
 * @param {string} args
 * @returns {Promise<void>}
 */
export async function whois(deps, args) {
  const members = await listMembers(deps.db);
  if (args === '') {
    if (members.length === 0) {
      await deps.reply('No one has joined yet.');
      return;
    }
    await replyPacked(deps, [
      `🔎 <b>All members (${members.length})</b>`,
      ...members.map((m) => `${nicknameHtml(m)}\n${whoLine(m)}${pastLines(m)}`),
    ]);
    return;
  }
  const key = nicknameKey(args);
  if (key === '') {
    await deps.reply('Usage: /whois [nickname]');
    return;
  }
  /** @type {Array<{ member: Member, emoji: string, name: string, from: number, to: number | null }>} */
  const held = [];
  for (const member of members) {
    if (member.nicknameKey === key) {
      held.push({ member, emoji: member.emoji, name: member.nickname, from: member.nicknameAt, to: null });
    }
    for (const past of pastNicknames(member)) {
      if (past.key === key) held.push({ member, emoji: past.emoji, name: past.name, from: past.from, to: past.to });
    }
  }
  if (held.length === 0) {
    await deps.reply(`No member holds or held <b>${escapeHtml(args)}</b>.`);
    return;
  }
  held.sort((a, b) => a.from - b.from);
  await replyPacked(deps, [
    `🔎 <b>Who is ${escapeHtml(args)}</b>`,
    ...held.map((h) => `${nicknameHtml({ emoji: h.emoji, nickname: h.name })}\n${whoLine(h.member)}\n`
      + `held ${heldTime(h.from)} → ${h.to === null ? 'now' : heldTime(h.to)}${pastLines(h.member)}`),
  ]);
}

/**
 * Handles /ban: the member who holds the nickname now is removed. When they
 * were active the others are told they left; they are told best-effort.
 * @param {ModerationDeps} deps
 * @param {string} args
 * @returns {Promise<void>}
 */
export async function ban(deps, args) {
  if (nicknameKey(args) === '') {
    await deps.reply('Usage: /ban &lt;nickname&gt;');
    return;
  }
  const member = await currentHolder(deps, args);
  if (!member) return;
  const who = nicknameHtml(member);
  const wasActive = await setMemberStatus(deps.db, member.userId, ['active'], 'banned', deps.now);
  const banned = wasActive
    ?? (await setMemberStatus(deps.db, member.userId, ['stopped', 'blocked'], 'banned', deps.now));
  if (!banned) {
    await deps.reply(`${who} is already removed.`);
    return;
  }
  if (wasActive) await deps.enqueueNotice(wasActive, 'left');
  await tell(deps, member.userId, MSG_REMOVED);
  await deps.reply(`Removed ${who}. Their messages stay in /messages.`);
}

/**
 * Handles /unban: the removed member who holds the nickname may rejoin with
 * /start, which tells the others they returned.
 * @param {ModerationDeps} deps
 * @param {string} args
 * @returns {Promise<void>}
 */
export async function unban(deps, args) {
  if (nicknameKey(args) === '') {
    await deps.reply('Usage: /unban &lt;nickname&gt;');
    return;
  }
  const member = await currentHolder(deps, args);
  if (!member) return;
  const who = nicknameHtml(member);
  const back = await setMemberStatus(deps.db, member.userId, ['banned'], 'stopped', deps.now);
  if (!back) {
    await deps.reply(`${who} is not removed.`);
    return;
  }
  await tell(deps, member.userId, MSG_UNBANNED);
  await deps.reply(`Let ${who} back in. They can rejoin with /start.`);
}

/**
 * Handles /setnickname: "[emoji] [name]" sets the owner's own nickname,
 * "<nickname> | [emoji] [name]" that of the member who holds <nickname> now.
 * A missing part keeps the current one. No daily limit. Another member who
 * is active is told their new name.
 * @param {ModerationDeps} deps
 * @param {string} args
 * @returns {Promise<void>}
 */
export async function setNickname(deps, args) {
  const bar = args.indexOf('|');
  const other = bar >= 0;
  const target = other ? args.slice(0, bar).trim() : '';
  const value = other ? args.slice(bar + 1) : args;
  if (value.trim() === '' || (other && nicknameKey(target) === '')) {
    await deps.reply(SETNICKNAME_USAGE);
    return;
  }
  let member = other ? await currentHolder(deps, target) : await getMember(deps.db, deps.ownerId);
  if (!member) {
    if (!other) await deps.reply(`Send /start to join first, or name a member. ${SETNICKNAME_USAGE}`);
    return;
  }
  const given = split(value);
  // A second round only when the row changed under the first.
  for (let round = 0; round < 2; round += 1) {
    const next = { emoji: given.emoji ?? member.emoji, nickname: given.name || member.nickname };
    const problem = validate({ emoji: next.emoji, name: next.nickname });
    if (problem === 'emoji_too_long') {
      await deps.reply('Use one emoji as the avatar.');
      return;
    }
    if (problem) {
      await deps.reply(`A nickname needs a letter or a digit and at most ${MAX_NAME_BYTES} bytes.`);
      return;
    }
    const self = isOwner(deps, member.userId);
    const who = self ? 'You are' : `${nicknameHtml(member)} is`;
    if (next.emoji === member.emoji && next.nickname === member.nickname) {
      await deps.reply(`${who} already ${nicknameHtml(member)}.`);
      return;
    }
    const outcome = await renameTo(deps.db, member, next, deps.now, self ? 'self' : 'owner');
    if (outcome.status === 'taken') {
      await deps.reply(`<b>${escapeHtml(next.nickname)}</b> is taken.`);
      return;
    }
    if (outcome.status === 'ok') {
      const renamed = outcome.member;
      await deps.reply(`${who} now ${nicknameHtml(renamed)}. Old messages show the new name.`);
      if (!self && renamed.status === 'active') {
        await tell(deps, renamed.userId, `The owner changed your nickname: you are now ${nicknameHtml(renamed)}.`);
      }
      return;
    }
    if (!outcome.member) break;
    member = outcome.member;
  }
  await deps.reply(MSG_RENAME_FAILED);
}
