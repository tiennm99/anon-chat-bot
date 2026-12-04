// An in-memory SQLite database behind the platform's raw `db.run/all/get`
// shape, built from the real schema so tests and the platform share one
// definition. Statements that return rows (RETURNING, SELECT) are read with
// `all`, so `run` gives back `rows` the way the platform does.

import { DatabaseSync } from 'node:sqlite';
import * as schema from '../../tgcloud/schema.js';
import { schemaDdl } from './db.js';

/**
 * @typedef {object} QueryRecord
 * @property {string} query
 * @property {Record<string, unknown>} params
 */

/**
 * @typedef {import('../../tgcloud/lib/store.js').Db & { raw: DatabaseSync, queries: QueryRecord[] }} TestDb
 */

/**
 * Copies a row out of SQLite's null-prototype object.
 * @param {unknown} row
 * @returns {Record<string, unknown>}
 */
function plain(row) {
  return { .../** @type {Record<string, unknown>} */ (row) };
}

/**
 * Opens a fresh in-memory database with the schema applied. Every query it
 * runs is recorded in `queries`, so tests can inspect the SQL the code sent.
 * @returns {TestDb}
 */
export function openDb() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(schemaDdl(Object.values(schema)).join(';\n'));
  /** @type {QueryRecord[]} */
  const queries = [];

  /**
   * @param {string} query
   * @param {Record<string, unknown>} params
   * @returns {import('node:sqlite').StatementSync}
   */
  const prepare = (query, params) => {
    if (typeof query !== 'string') throw new TypeError('the fake db takes a query string');
    queries.push({ query, params });
    return raw.prepare(query);
  };

  return {
    raw,
    queries,
    async run(query, params = {}) {
      const stmt = prepare(query, params);
      if (stmt.columns().length > 0) {
        const rows = stmt.all(params).map(plain);
        return { rowsAffected: rows.length, lastInsertRowid: 0, rows };
      }
      const r = stmt.run(params);
      return { rowsAffected: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid), rows: [] };
    },
    async all(query, params = {}) {
      return prepare(query, params).all(params).map(plain);
    },
    async get(query, params = {}) {
      const row = prepare(query, params).get(params);
      return row ? plain(row) : null;
    },
  };
}
