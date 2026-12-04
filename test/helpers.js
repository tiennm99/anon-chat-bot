// Shared builders for the suites: members, posts and update payloads with
// small, obviously fake user ids.

import { nicknameKey } from '../tgcloud/lib/nickname.js';
import { fanOut, insertMember, insertPost } from '../tgcloud/lib/store.js';

/** A fixed moment, 10:00:00 UTC, far from a day boundary. */
export const T0 = Date.UTC(2026, 0, 15, 10, 0, 0) / 1000;

/** A rule with no owner and room for everyone. */
export const OPEN_RULE = Object.freeze({ ownerId: 0, cap: 1000 });

/**
 * Adds a member row, then moves it to `status` when that is not active.
 * @param {import('../tgcloud/lib/store.js').Db} db
 * @param {number} userId
 * @param {{ nickname?: string, emoji?: string, status?: string, tgName?: string | null, now?: number }} [opts]
 * @returns {Promise<import('../tgcloud/lib/store.js').Member>}
 */
export async function addMember(db, userId, opts = {}) {
  const nickname = opts.nickname ?? `Member ${userId}`;
  const now = opts.now ?? T0;
  const row = await insertMember(db, {
    userId,
    nickname,
    emoji: opts.emoji ?? '🦊',
    nicknameKey: nicknameKey(nickname),
    tgName: opts.tgName === undefined ? `User ${userId}` : opts.tgName,
  }, now, OPEN_RULE);
  if (!row) throw new Error(`member ${userId} was not added`);
  if (opts.status && opts.status !== 'active') {
    await db.run('UPDATE members SET status = :s WHERE user_id = :u', { ':s': opts.status, ':u': userId });
    return { ...row, status: /** @type {typeof row.status} */ (opts.status) };
  }
  return row;
}

/**
 * Stores a text message from `authorId` and queues it for the other active members.
 * @param {import('../tgcloud/lib/store.js').Db} db
 * @param {number} authorId
 * @param {number} messageId source message id, unique per author
 * @param {{ text?: string, now?: number }} [opts]
 * @returns {Promise<number>} the post id
 */
export async function addPost(db, authorId, messageId, opts = {}) {
  const { id } = await insertPost(db, {
    kind: 'msg',
    authorId,
    srcChatId: authorId,
    srcMessageId: messageId,
    text: opts.text ?? `message ${messageId}`,
    entities: null,
    fileKind: null,
    fileId: null,
    headerName: `Member ${authorId}`,
    headerEmoji: '🦊',
    noticeHtml: null,
  }, opts.now ?? T0);
  await fanOut(db, id, authorId);
  return id;
}

/**
 * Reads every delivery, oldest first.
 * @param {import('../tgcloud/lib/store.js').Db} db
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export function deliveryRows(db) {
  return db.all('SELECT * FROM deliveries ORDER BY id', {});
}

/**
 * Returns a random source that replays `values` in order, then repeats the last.
 * @param {number[]} values each in [0, 1)
 * @returns {() => number}
 */
export function sequence(values) {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)];
}
