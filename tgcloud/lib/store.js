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
