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
