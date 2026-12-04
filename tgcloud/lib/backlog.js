// /messages: the latest relayed messages, sent as text under each author's
// current nickname. Also sent to a member who just joined. Kept apart from
// members.js because render.js imports members.js, and this module needs
// render.js. No SDK import: the database and the sender are injected.

import { BACKLOG_ITEM_MAX, BACKLOG_MAX_PAGES, BACKLOG_SIZE } from './config.js';
import { escapeHtml, nicknameHtml } from './members.js';
import { clip, fileLabel, packPages } from './render.js';
import { latestMessages, listMembers } from './store.js';
import { localStamp } from './time.js';

export const MSG_NO_MESSAGES = 'No messages yet. Anything you send here goes to every member.';

/** Shown for an author with no member row; members are never deleted. */
const UNKNOWN_AUTHOR = Object.freeze({ nickname: 'Unknown member', emoji: '' });

/**
 * What the backlog needs.
 * @typedef {object} BacklogDeps
 * @property {import('./store.js').Db} db
 * @property {import('./members.js').Reply} reply sends to the reader's chat
 * @property {number} now unix seconds
 */

/**
 * Returns when a message was sent, as the backlog shows it: HH:MM today,
 * else dd/MM HH:MM, in the bot's local time.
 * @param {number} at unix seconds
 * @param {number} now unix seconds
 * @returns {string}
 */
export function backlogTime(at, now) {
  const t = localStamp(at);
  const today = localStamp(now);
  const sameDay = t.year === today.year && t.month === today.month && t.day === today.day;
  return sameDay ? t.time : `${t.day}/${t.month} ${t.time}`;
}

/**
 * Renders one stored message for the backlog, as HTML.
 * @param {import('./store.js').BacklogPost} post
 * @param {{ emoji?: string | null, nickname: string }} author
 * @param {boolean} own true when the reader wrote it
 * @param {number} now unix seconds
 * @returns {string}
 */
export function backlogItem(post, author, own, now) {
  const head = `${nicknameHtml(author)}${escapeHtml(`${own ? ' (you)' : ''} · ${backlogTime(post.createdAt, now)}`)}`;
  const text = post.text ?? '';
  const body = post.fileKind ? (text === '' ? fileLabel(post.fileKind) : `${fileLabel(post.fileKind)}\n${text}`) : text;
  return `${head}\n${escapeHtml(clip(body, BACKLOG_ITEM_MAX))}`;
}

/**
 * Sends the latest {@link BACKLOG_SIZE} messages to a reader, oldest first,
 * in at most {@link BACKLOG_MAX_PAGES} messages counted from the newest. It
 * stops at the first page the sender refuses (budget spent or Telegram
 * asked to slow down); pages already sent stay.
 * @param {BacklogDeps} deps
 * @param {number} readerId
 * @returns {Promise<void>}
 */
export async function sendBacklog(deps, readerId) {
  const posts = await latestMessages(deps.db, BACKLOG_SIZE);
  if (posts.length === 0) {
    await deps.reply(MSG_NO_MESSAGES);
    return;
  }
  const members = new Map((await listMembers(deps.db)).map((m) => [m.userId, m]));
  const items = posts.map((p) => backlogItem(
    p,
    members.get(p.authorId) ?? UNKNOWN_AUTHOR,
    p.authorId === readerId,
    deps.now,
  ));
  for (const page of packPages(items, BACKLOG_MAX_PAGES)) {
    if (!(await deps.reply(page))) return;
  }
}
