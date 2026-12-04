// Data access for the bot. Every query is raw SQL with :name parameters, and
// the database handle is the first argument of every function, so this module
// imports nothing from the SDK and runs unchanged against a test database.
// No transactions are available: each invariant holds in one statement.

/**
 * @typedef {object} RunResult
 * @property {number} rowsAffected
 * @property {number} lastInsertRowid
 * @property {Array<Record<string, unknown>>} rows
 */

/**
 * The subset of the platform database this module uses.
 * @typedef {object} Db
 * @property {(query: string, params?: Record<string, unknown>) => Promise<RunResult>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>} all
 * @property {(query: string, params?: Record<string, unknown>) => Promise<Record<string, unknown> | null>} get
 */

/** Seconds a handled update id is remembered. */
const UPDATE_KEEP_S = 2 * 86400;

/**
 * Reads one setting.
 * @param {Db} db
 * @param {string} key
 * @returns {Promise<string | null>}
 */
export async function getSetting(db, key) {
  const row = await db.get('SELECT value FROM settings WHERE key = :key', { ':key': key });
  return row?.value == null ? null : String(row.value);
}

/**
 * Creates or replaces one setting.
 * @param {Db} db
 * @param {string} key
 * @param {string | null} value
 * @returns {Promise<void>}
 */
export async function setSetting(db, key, value) {
  await db.run(
    'INSERT INTO settings (key, value) VALUES (:key, :value) '
      + 'ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    { ':key': key, ':value': value },
  );
}

/**
 * Records the latest error as a category and a place, never its content.
 * @param {Db} db
 * @param {string} category
 * @param {string} place
 * @param {number} now unix seconds
 * @returns {Promise<void>}
 */
export async function recordError(db, category, place, now) {
  await setSetting(db, 'last_error', JSON.stringify({ category, place, at: now }));
}

/**
 * Marks an update as handled.
 * @param {Db} db
 * @param {number} updateId
 * @param {number} now unix seconds
 * @returns {Promise<boolean>} true the first time, false for a redelivery
 */
export async function markUpdate(db, updateId, now) {
  const result = await db.run(
    'INSERT INTO processed_updates (update_id, at) VALUES (:id, :at) '
      + 'ON CONFLICT (update_id) DO NOTHING',
    { ':id': updateId, ':at': now },
  );
  return Number(result.rowsAffected) === 1;
}

/**
 * Forgets handled update ids older than the redelivery window.
 * @param {Db} db
 * @param {number} now unix seconds
 * @returns {Promise<number>} rows removed
 */
export async function pruneUpdates(db, now) {
  const result = await db.run(
    'DELETE FROM processed_updates WHERE at < :cutoff',
    { ':cutoff': now - UPDATE_KEEP_S },
  );
  return Number(result.rowsAffected);
}

/**
 * Counts one use for /stats.
 * @param {Db} db
 * @param {string} day local date, YYYY-MM-DD
 * @param {number} userId
 * @param {'chat' | 'command'} kind
 * @param {string} [sub] command name; empty for chat
 * @returns {Promise<void>}
 */
export async function countUsage(db, day, userId, kind, sub = '') {
  await db.run(
    'INSERT INTO usage (day, user_id, kind, sub, count) VALUES (:day, :user, :kind, :sub, 1) '
      + 'ON CONFLICT (day, user_id, kind, sub) DO UPDATE SET count = count + 1',
    { ':day': day, ':user': userId, ':kind': kind, ':sub': sub },
  );
}

/**
 * Removes usage counters for days before the oldest kept day.
 * @param {Db} db
 * @param {string} oldestDay local date, YYYY-MM-DD; this day is kept
 * @returns {Promise<number>} rows removed
 */
export async function pruneUsage(db, oldestDay) {
  const result = await db.run('DELETE FROM usage WHERE day < :day', { ':day': oldestDay });
  return Number(result.rowsAffected);
}

/**
 * A member row as stored, in camelCase.
 * @typedef {object} Member
 * @property {number} userId
 * @property {'active' | 'stopped' | 'blocked' | 'banned'} status
 * @property {string} nickname name without the avatar
 * @property {string} emoji avatar, "" when there is none
 * @property {string} nicknameKey
 * @property {number} nicknameAt unix seconds
 * @property {string} history JSON array of past nicknames, oldest first
 * @property {string | null} tgName
 * @property {number} joinedAt unix seconds
 * @property {number} statusAt unix seconds
 * @property {number} rev
 */

/** Statuses a member row may hold, in the order the schema lists them. */
export const MEMBER_STATUSES = Object.freeze(['active', 'stopped', 'blocked', 'banned']);

/**
 * Who is checked against the member cap. `ownerId` 0 means no owner is set:
 * user ids are positive, so the cap then counts every active member.
 * @typedef {object} CapRule
 * @property {number} ownerId the owner's user id, 0 when unset
 * @property {number} cap most active members, the owner not counted
 */

/** The cap test shared by joining and returning; the owner always passes. */
const UNDER_CAP = '(:isOwner = 1 OR (SELECT count(*) FROM members '
  + "WHERE status = 'active' AND user_id <> :owner) < :cap)";

/**
 * Maps a raw member row (snake_case, from `db.all`/`RETURNING`) to a {@link Member}.
 * @param {Record<string, unknown> | null | undefined} row
 * @returns {Member | null}
 */
export function toMember(row) {
  if (!row) return null;
  return {
    userId: Number(row.user_id),
    status: /** @type {Member['status']} */ (String(row.status)),
    nickname: String(row.nickname),
    emoji: String(row.emoji ?? ''),
    nicknameKey: String(row.nickname_key),
    nicknameAt: Number(row.nickname_at),
    history: String(row.history ?? '[]'),
    tgName: row.tg_name == null ? null : String(row.tg_name),
    joinedAt: Number(row.joined_at),
    statusAt: Number(row.status_at),
    rev: Number(row.rev),
  };
}

/**
 * Returns the cap parameters for one user.
 * @param {number} userId
 * @param {CapRule} rule
 * @returns {Record<string, number>}
 */
function capParams(userId, { ownerId, cap }) {
  return {
    ':isOwner': ownerId > 0 && userId === ownerId ? 1 : 0,
    ':owner': ownerId > 0 ? ownerId : 0,
    ':cap': cap,
  };
}

/**
 * Builds `:s0, :s1, …` placeholders and their values for a status list.
 * @param {ReadonlyArray<string>} statuses
 * @returns {{ list: string, params: Record<string, string> }}
 */
function statusParams(statuses) {
  if (statuses.length === 0) throw new Error('status list is empty');
  /** @type {Record<string, string>} */
  const params = {};
  const names = statuses.map((s, i) => {
    if (!MEMBER_STATUSES.includes(s)) throw new Error(`unknown member status: ${s}`);
    params[`:s${i}`] = s;
    return `:s${i}`;
  });
  return { list: names.join(', '), params };
}

/**
 * Reads one member.
 * @param {Db} db
 * @param {number} userId
 * @returns {Promise<Member | null>}
 */
export async function getMember(db, userId) {
  return toMember(await db.get('SELECT * FROM members WHERE user_id = :user', { ':user': userId }));
}

/**
 * Returns the user id holding a nickname key, or null when it is free.
 * @param {Db} db
 * @param {string} nicknameKey
 * @returns {Promise<number | null>}
 */
export async function nicknameHolder(db, nicknameKey) {
  const row = await db.get(
    'SELECT user_id FROM members WHERE nickname_key = :key',
    { ':key': nicknameKey },
  );
  return row ? Number(row.user_id) : null;
}

/**
 * Adds an active member in one statement, only while the group is under the
 * cap (the owner always passes). Nothing is inserted when the user already
 * has a row, when another member holds the nickname key, or when the group
 * is full; the caller re-reads to tell which.
 * @param {Db} db
 * @param {object} member
 * @param {number} member.userId
 * @param {string} member.nickname
 * @param {string} member.emoji
 * @param {string} member.nicknameKey
 * @param {string | null} member.tgName
 * @param {number} now unix seconds
 * @param {CapRule} rule
 * @returns {Promise<Member | null>} the new row, or null when nothing was inserted
 */
export async function insertMember(db, member, now, rule) {
  const result = await db.run(
    'INSERT INTO members (user_id, status, nickname, emoji, nickname_key, nickname_at, '
      + 'history, tg_name, joined_at, status_at, rev) '
      + "SELECT :user, 'active', :nickname, :emoji, :key, :now, '[]', :tgName, :now, :now, 0 "
      + `WHERE ${UNDER_CAP} `
      + 'ON CONFLICT DO NOTHING RETURNING *',
    {
      ':user': member.userId,
      ':nickname': member.nickname,
      ':emoji': member.emoji,
      ':key': member.nicknameKey,
      ':tgName': member.tgName,
      ':now': now,
      ...capParams(member.userId, rule),
    },
  );
  return toMember(result.rows?.[0]);
}

/**
 * Makes a stopped or blocked member active again in one statement, only while
 * the group is under the cap (the owner always passes). A banned member is
 * never changed.
 * @param {Db} db
 * @param {number} userId
 * @param {number} now unix seconds
 * @param {CapRule} rule
 * @returns {Promise<Member | null>} the updated row, or null when nothing changed
 */
export async function reactivateMember(db, userId, now, rule) {
  const result = await db.run(
    "UPDATE members SET status = 'active', status_at = :now "
      + "WHERE user_id = :user AND status IN ('stopped', 'blocked') "
      + `AND ${UNDER_CAP} RETURNING *`,
    { ':user': userId, ':now': now, ...capParams(userId, rule) },
  );
  return toMember(result.rows?.[0]);
}

/**
 * Moves a member to `to` only when their status is one of `from`.
 * @param {Db} db
 * @param {number} userId
 * @param {ReadonlyArray<Member['status']>} from
 * @param {Member['status']} to
 * @param {number} now unix seconds
 * @returns {Promise<Member | null>} the updated row, or null when nothing changed
 */
export async function setMemberStatus(db, userId, from, to, now) {
  if (!MEMBER_STATUSES.includes(to)) throw new Error(`unknown member status: ${to}`);
  const { list, params } = statusParams(from);
  const result = await db.run(
    `UPDATE members SET status = :to, status_at = :now WHERE user_id = :user AND status IN (${list}) `
      + 'RETURNING *',
    { ':user': userId, ':to': to, ':now': now, ...params },
  );
  return toMember(result.rows?.[0]);
}

/**
 * Stores a member's current Telegram name, writing only when it changed.
 * Does nothing for a user who is not a member.
 * @param {Db} db
 * @param {number} userId
 * @param {string | null} tgName
 * @returns {Promise<void>}
 */
export async function refreshTgName(db, userId, tgName) {
  await db.run(
    'UPDATE members SET tg_name = :name WHERE user_id = :user AND tg_name IS NOT :name',
    { ':user': userId, ':name': tgName },
  );
}

/**
 * Reads the owner's user id from the `owner_id` setting.
 * @param {Db} db
 * @returns {Promise<number>} the id, or 0 when unset or not a positive integer
 */
export async function getOwnerId(db) {
  const id = Number(await getSetting(db, 'owner_id'));
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

/**
 * Names the kind of a failure for {@link recordError}, without its content:
 * `api_<code>` for a Bot API error, `internal` for anything else.
 * @param {unknown} err
 * @returns {string}
 */
export function errorCategory(err) {
  const code = /** @type {{ code?: unknown } | null} */ (err)?.code;
  return Number.isInteger(code) ? `api_${code}` : 'internal';
}

// ---------------------------------------------------------------------------
// Posts and the delivery queue. Every query on open deliveries repeats the
// partial index's predicate `state IN ('pending','sending')` as an AND term,
// so SQLite can use that index instead of reading finished rows.

/** Seconds a finished delivery is kept before it is pruned. */
const DONE_KEEP_S = 86400;

/** Seconds a notice must exist before the prune may remove it. */
const NOTICE_MIN_AGE_S = 300;

/**
 * A post to store.
 * @typedef {object} NewPost
 * @property {'msg' | 'notice'} kind
 * @property {number} authorId
 * @property {number | null} srcChatId
 * @property {number | null} srcMessageId
 * @property {string | null} text
 * @property {string | null} entities JSON
 * @property {string | null} fileKind
 * @property {string | null} fileId
 * @property {string | null} headerName
 * @property {string | null} headerEmoji
 * @property {string | null} noticeHtml
 */

/**
 * Stores a post once per source message. A redelivered message returns the
 * id stored the first time.
 * @param {Db} db
 * @param {NewPost} post
 * @param {number} now unix seconds
 * @returns {Promise<{ id: number, created: boolean }>}
 */
export async function insertPost(db, post, now) {
  const result = await db.run(
    'INSERT INTO posts (kind, author_id, src_chat_id, src_message_id, text, entities, file_kind, '
      + 'file_id, header_name, header_emoji, notice_html, created_at) '
      + 'VALUES (:kind, :author, :srcChat, :srcMsg, :text, :entities, :fileKind, :fileId, '
      + ':headerName, :headerEmoji, :noticeHtml, :now) '
      + 'ON CONFLICT (src_chat_id, src_message_id) DO NOTHING RETURNING id',
    {
      ':kind': post.kind,
      ':author': post.authorId,
      ':srcChat': post.srcChatId,
      ':srcMsg': post.srcMessageId,
      ':text': post.text,
      ':entities': post.entities,
      ':fileKind': post.fileKind,
      ':fileId': post.fileId,
      ':headerName': post.headerName,
      ':headerEmoji': post.headerEmoji,
      ':noticeHtml': post.noticeHtml,
      ':now': now,
    },
  );
  const row = result.rows?.[0];
  if (row) return { id: Number(row.id), created: true };
  const existing = await db.get(
    'SELECT id FROM posts WHERE src_chat_id = :srcChat AND src_message_id = :srcMsg',
    { ':srcChat': post.srcChatId, ':srcMsg': post.srcMessageId },
  );
  if (!existing) throw new Error('post was neither inserted nor found');
  return { id: Number(existing.id), created: false };
}

/**
 * Queues one copy of a post for every active member except its author.
 * Running it again for the same post adds nothing for the same members.
 * @param {Db} db
 * @param {number} postId
 * @param {number} authorId
 * @returns {Promise<number>} deliveries added
 */
export async function fanOut(db, postId, authorId) {
  const result = await db.run(
    'INSERT INTO deliveries (post_id, recipient_id) '
      + "SELECT :post, user_id FROM members WHERE status = 'active' AND user_id <> :author "
      + 'ON CONFLICT DO NOTHING',
    { ':post': postId, ':author': authorId },
  );
  return Number(result.rowsAffected);
}

/**
 * Marks open deliveries of posts older than the TTL as expired: pending
 * ones, and sending ones whose lease ran out.
 * @param {Db} db
 * @param {number} now unix seconds
 * @param {number} leaseS
 * @param {number} ttlS
 * @returns {Promise<number>} deliveries expired
 */
export async function expireDeliveries(db, now, leaseS, ttlS) {
  const result = await db.run(
    "UPDATE deliveries SET state = 'expired', done_at = :now "
      + "WHERE state IN ('pending','sending') "
      + "AND (state = 'pending' OR claimed_at < :leaseCut) "
      + 'AND post_id IN (SELECT id FROM posts WHERE created_at < :ttlCut)',
    { ':now': now, ':leaseCut': now - leaseS, ':ttlCut': now - ttlS },
  );
  return Number(result.rowsAffected);
}

/**
 * Claims up to `limit` deliveries in one statement. Only each recipient's
 * oldest open delivery is a candidate, and only when it is ready (pending
 * past its backoff, or sending with an expired lease), so a recipient's
 * copies arrive in order. A lease reclaim counts as an attempt.
 * @param {Db} db
 * @param {number} now unix seconds; stored as the claim stamp
 * @param {number} leaseS
 * @param {number} limit
 * @returns {Promise<number[]>} claimed ids, ascending
 */
export async function claimDeliveries(db, now, leaseS, limit) {
  if (limit <= 0) return [];
  const result = await db.run(
    "UPDATE deliveries SET state = 'sending', claimed_at = :now, "
      + "attempts = attempts + (state = 'sending') "
      + 'WHERE id IN ('
      + 'SELECT h.id FROM deliveries h '
      + "WHERE h.state IN ('pending','sending') "
      + 'AND h.id IN (SELECT min(id) FROM deliveries '
      + "WHERE state IN ('pending','sending') GROUP BY recipient_id) "
      + "AND ((h.state = 'pending' AND h.not_before <= :now) "
      + "OR (h.state = 'sending' AND h.claimed_at < :leaseCut)) "
      + 'ORDER BY h.id LIMIT :n) '
      + 'RETURNING id',
    { ':now': now, ':leaseCut': now - leaseS, ':n': limit },
  );
  return (result.rows ?? []).map((r) => Number(r.id)).sort((a, b) => a - b);
}

/**
 * Builds `:i0, :i1, …` placeholders and their values for an id list.
 * @param {ReadonlyArray<number>} ids
 * @returns {{ list: string, params: Record<string, number> }}
 */
function idParams(ids) {
  if (ids.length === 0) throw new Error('id list is empty');
  /** @type {Record<string, number>} */
  const params = {};
  const names = ids.map((id, i) => {
    params[`:i${i}`] = id;
    return `:i${i}`;
  });
  return { list: names.join(', '), params };
}

/**
 * A claimed delivery with what sending it needs.
 * @typedef {object} BatchRow
 * @property {number} id
 * @property {number} postId
 * @property {number} recipientId
 * @property {number} attempts
 * @property {number} claimedAt
 * @property {string} recipientStatus
 * @property {string | null} authorStatus null when the author has no row
 * @property {import('./render.js').RenderPost & { authorId: number }} post
 */

/**
 * Loads claimed deliveries with their post and both members. A delivery
 * whose post or recipient row is gone is not returned.
 * @param {Db} db
 * @param {ReadonlyArray<number>} ids
 * @returns {Promise<BatchRow[]>} ascending by id
 */
export async function loadBatch(db, ids) {
  const { list, params } = idParams(ids);
  const rows = await db.all(
    'SELECT d.id AS id, d.post_id AS post_id, d.recipient_id AS recipient_id, '
      + 'd.attempts AS attempts, d.claimed_at AS claimed_at, '
      + 'p.kind AS kind, p.author_id AS author_id, p.src_chat_id AS src_chat_id, '
      + 'p.src_message_id AS src_message_id, p.text AS text, p.entities AS entities, '
      + 'p.file_kind AS file_kind, p.file_id AS file_id, p.header_name AS header_name, '
      + 'p.header_emoji AS header_emoji, p.notice_html AS notice_html, '
      + 'r.status AS recipient_status, a.status AS author_status '
      + 'FROM deliveries d '
      + 'JOIN posts p ON p.id = d.post_id '
      + 'JOIN members r ON r.user_id = d.recipient_id '
      + 'LEFT JOIN members a ON a.user_id = p.author_id '
      + `WHERE d.id IN (${list}) ORDER BY d.id`,
    params,
  );
  /**
   * @param {unknown} v
   * @returns {string | null}
   */
  const str = (v) => (v == null ? null : String(v));
  /**
   * @param {unknown} v
   * @returns {number | null}
   */
  const num = (v) => (v == null ? null : Number(v));
  return rows.map((r) => ({
    id: Number(r.id),
    postId: Number(r.post_id),
    recipientId: Number(r.recipient_id),
    attempts: Number(r.attempts),
    claimedAt: Number(r.claimed_at),
    recipientStatus: String(r.recipient_status),
    authorStatus: str(r.author_status),
    post: {
      kind: /** @type {'msg' | 'notice'} */ (String(r.kind)),
      authorId: Number(r.author_id),
      srcChatId: num(r.src_chat_id),
      srcMessageId: num(r.src_message_id),
      text: str(r.text),
      entities: str(r.entities),
      fileKind: str(r.file_kind),
      fileId: str(r.file_id),
      headerName: str(r.header_name),
      headerEmoji: str(r.header_emoji),
      noticeHtml: str(r.notice_html),
    },
  }));
}

/**
 * Finishes a claimed delivery, only while this claim still holds it.
 * @param {Db} db
 * @param {number} id
 * @param {number} claimedAt the claim stamp
 * @param {'sent' | 'skipped' | 'failed'} state
 * @param {number} now unix seconds
 * @returns {Promise<boolean>} true when the row changed
 */
export async function finishDelivery(db, id, claimedAt, state, now) {
  if (!['sent', 'skipped', 'failed'].includes(state)) throw new Error(`not a final state: ${state}`);
  const result = await db.run(
    'UPDATE deliveries SET state = :state, done_at = :now '
      + "WHERE id = :id AND state = 'sending' AND claimed_at = :claimedAt",
    { ':id': id, ':state': state, ':now': now, ':claimedAt': claimedAt },
  );
  return Number(result.rowsAffected) === 1;
}

/**
 * Puts a claimed delivery back after a send error, counting the attempt.
 * @param {Db} db
 * @param {number} id
 * @param {number} claimedAt the claim stamp
 * @param {number} attempts the new attempt count
 * @param {number} notBefore unix seconds before which it is not retried
 * @returns {Promise<boolean>} true when the row changed
 */
export async function retryDelivery(db, id, claimedAt, attempts, notBefore) {
  const result = await db.run(
    "UPDATE deliveries SET state = 'pending', claimed_at = NULL, attempts = :attempts, "
      + 'not_before = :notBefore '
      + "WHERE id = :id AND state = 'sending' AND claimed_at = :claimedAt",
    { ':id': id, ':claimedAt': claimedAt, ':attempts': attempts, ':notBefore': notBefore },
  );
  return Number(result.rowsAffected) === 1;
}

/**
 * Returns unsent claimed deliveries to pending without counting an attempt.
 * @param {Db} db
 * @param {ReadonlyArray<number>} ids
 * @param {number} claimedAt the claim stamp
 * @returns {Promise<number>} deliveries released
 */
export async function releaseDeliveries(db, ids, claimedAt) {
  if (ids.length === 0) return 0;
  const { list, params } = idParams(ids);
  const result = await db.run(
    "UPDATE deliveries SET state = 'pending', claimed_at = NULL "
      + `WHERE id IN (${list}) AND state = 'sending' AND claimed_at = :claimedAt`,
    { ...params, ':claimedAt': claimedAt },
  );
  return Number(result.rowsAffected);
}

/**
 * Bounds the relay tables: keeps the newest `keep` messages and any post
 * with open deliveries, drops notices nobody is still owed, and drops
 * finished deliveries after a day.
 * @param {Db} db
 * @param {number} now unix seconds
 * @param {number} keep messages kept for the backlog
 * @returns {Promise<void>}
 */
export async function pruneRelay(db, now, keep) {
  const noOpen = 'NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.post_id = posts.id '
    + "AND d.state IN ('pending','sending'))";
  await db.run(
    "DELETE FROM posts WHERE kind = 'msg' "
      + "AND id NOT IN (SELECT id FROM posts WHERE kind = 'msg' ORDER BY id DESC LIMIT :keep) "
      + `AND ${noOpen}`,
    { ':keep': keep },
  );
  // The age floor keeps a notice that is still being fanned out.
  await db.run(
    `DELETE FROM posts WHERE kind = 'notice' AND created_at < :cut AND ${noOpen}`,
    { ':cut': now - NOTICE_MIN_AGE_S },
  );
  await db.run(
    "DELETE FROM deliveries WHERE state NOT IN ('pending','sending') AND done_at < :cut",
    { ':cut': now - DONE_KEEP_S },
  );
}

// ---------------------------------------------------------------------------
// Commands: renames, member lists, the backlog and /stats.

/**
 * Lists every member, in the order they joined.
 * @param {Db} db
 * @returns {Promise<Member[]>}
 */
export async function listMembers(db) {
  const rows = await db.all('SELECT * FROM members ORDER BY joined_at, user_id', {});
  return rows.map((r) => /** @type {Member} */ (toMember(r)));
}

/**
 * Renames a member in one compare-and-set statement: nothing changes when
 * the row's `rev` moved since it was read, or when another member holds the
 * new key (the conflict is ignored, never thrown).
 * @param {Db} db
 * @param {number} userId
 * @param {number} rev the `rev` the caller read
 * @param {{ nickname: string, emoji: string, nicknameKey: string }} next
 * @param {string} history the new history, JSON
 * @param {number} now unix seconds
 * @returns {Promise<Member | null>} the updated row, or null when nothing changed
 */
export async function renameMember(db, userId, rev, next, history, now) {
  const result = await db.run(
    'UPDATE OR IGNORE members SET nickname = :nickname, emoji = :emoji, nickname_key = :key, '
      + 'nickname_at = :now, history = :history, rev = rev + 1 '
      + 'WHERE user_id = :user AND rev = :rev RETURNING *',
    {
      ':user': userId,
      ':rev': rev,
      ':nickname': next.nickname,
      ':emoji': next.emoji,
      ':key': next.nicknameKey,
      ':history': history,
      ':now': now,
    },
  );
  return toMember(result.rows?.[0]);
}

/**
 * A stored message as the backlog shows it.
 * @typedef {object} BacklogPost
 * @property {number} authorId
 * @property {string | null} text
 * @property {string | null} fileKind
 * @property {number} createdAt unix seconds
 */

/**
 * Returns the newest relayed messages, oldest first. Notices are left out.
 * @param {Db} db
 * @param {number} limit
 * @returns {Promise<BacklogPost[]>}
 */
export async function latestMessages(db, limit) {
  const rows = await db.all(
    "SELECT author_id, text, file_kind, created_at FROM posts WHERE kind = 'msg' "
      + 'ORDER BY id DESC LIMIT :n',
    { ':n': limit },
  );
  return rows.reverse().map((r) => ({
    authorId: Number(r.author_id),
    text: r.text == null ? null : String(r.text),
    fileKind: r.file_kind == null ? null : String(r.file_kind),
    createdAt: Number(r.created_at),
  }));
}

/**
 * One user's usage over a period.
 * @typedef {object} UsageTotal
 * @property {number} userId
 * @property {string | null} tgName
 * @property {number} count
 * @property {Record<string, number>} subs per command; empty for chat
 */

/**
 * Sums usage per user from a day on, most used first, then by user id.
 * @param {Db} db
 * @param {'chat' | 'command'} kind
 * @param {string} fromDay local date, YYYY-MM-DD; this day is counted
 * @returns {Promise<UsageTotal[]>}
 */
export async function usageTotals(db, kind, fromDay) {
  const rows = await db.all(
    'SELECT u.user_id AS user_id, u.sub AS sub, sum(u.count) AS n, m.tg_name AS tg_name '
      + 'FROM usage u LEFT JOIN members m ON m.user_id = u.user_id '
      + 'WHERE u.kind = :kind AND u.day >= :from GROUP BY u.user_id, u.sub',
    { ':kind': kind, ':from': fromDay },
  );
  /** @type {Map<number, UsageTotal>} */
  const byUser = new Map();
  for (const r of rows) {
    const userId = Number(r.user_id);
    let total = byUser.get(userId);
    if (!total) {
      total = { userId, tgName: r.tg_name == null ? null : String(r.tg_name), count: 0, subs: {} };
      byUser.set(userId, total);
    }
    const n = Number(r.n);
    total.count += n;
    if (r.sub) total.subs[String(r.sub)] = (total.subs[String(r.sub)] ?? 0) + n;
  }
  return [...byUser.values()].sort((a, b) => b.count - a.count || a.userId - b.userId);
}

/**
 * Counts members per status.
 * @param {Db} db
 * @returns {Promise<Record<string, number>>} every status, 0 when none
 */
export async function statusCounts(db) {
  const rows = await db.all('SELECT status, count(*) AS n FROM members GROUP BY status', {});
  /** @type {Record<string, number>} */
  const out = Object.fromEntries(MEMBER_STATUSES.map((s) => [s, 0]));
  for (const r of rows) out[String(r.status)] = Number(r.n);
  return out;
}

/**
 * The delivery queue's health for /stats.
 * @typedef {object} QueueHealth
 * @property {number} open deliveries pending or being sent
 * @property {number | null} oldestOpenAt unix seconds of the oldest open copy's post
 * @property {number} failed failed deliveries still kept
 */

/**
 * Reads the delivery queue's health.
 * @param {Db} db
 * @returns {Promise<QueueHealth>}
 */
export async function queueHealth(db) {
  const open = await db.get(
    'SELECT count(*) AS n, min(p.created_at) AS oldest FROM deliveries d '
      + 'JOIN posts p ON p.id = d.post_id '
      + "WHERE d.state IN ('pending','sending')",
    {},
  );
  const failed = await db.get("SELECT count(*) AS n FROM deliveries WHERE state = 'failed'", {});
  return {
    open: Number(open?.n ?? 0),
    oldestOpenAt: open?.oldest == null ? null : Number(open.oldest),
    failed: Number(failed?.n ?? 0),
  };
}
