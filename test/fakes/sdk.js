// The `sdk` module as the handlers and endpoints see it in tests (Vitest
// aliases `sdk` here). `api` records every call and answers from scripted
// responses; `db` runs on a fresh in-memory SQLite database per `reset()`.
// Nothing here reaches the network.

import { openDb } from './sqlite.js';

/** A failed Bot API call, shaped like the platform's. */
export class BotApiError extends Error {
  /**
   * @param {string} method
   * @param {{ error_code: number, description?: string, parameters?: Record<string, unknown> }} body
   */
  constructor(method, { error_code: code, description = `error ${code}`, parameters }) {
    super(description);
    this.name = 'BotApiError';
    this.method = method;
    this.code = code;
    this.description = description;
    this.parameters = parameters;
  }
}

/** An endpoint's refusal of a Mini App call, shaped like the platform's. */
export class EndpointError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string }} [opts]
   */
  constructor(message, opts = {}) {
    super(message);
    this.name = 'EndpointError';
    this.code = opts.code;
  }
}

/**
 * One recorded Bot API call.
 * @typedef {object} ApiCall
 * @property {string} method
 * @property {Record<string, unknown>} params
 */

/**
 * Answers one call: return a result, or throw to fail it.
 * @callback Responder
 * @param {Record<string, unknown>} params
 * @param {ApiCall} call
 * @returns {unknown}
 */

/**
 * A recording Bot API. `api.<method>(params)` records the call, then runs
 * the first matching scripted responder; without one it resolves to a
 * message for send and copy methods and to `true` for anything else.
 * @returns {{
 *   api: import('../../tgcloud/lib/relay.js').Api,
 *   calls: ApiCall[],
 *   on: (method: string, responder: Responder, times?: number) => void,
 *   fail: (method: string, code: number, description?: string, parameters?: Record<string, unknown>, times?: number) => void,
 *   clear: () => void,
 * }}
 */
export function createApi() {
  /** @type {ApiCall[]} */
  const calls = [];
  /** @type {Array<{ method: string, responder: Responder, left: number }>} */
  let script = [];
  let nextMessageId = 1000;

  const api = new Proxy({}, {
    get(_target, method) {
      if (typeof method !== 'string' || method === 'then') return undefined;
      return async (/** @type {Record<string, unknown>} */ params = {}) => {
        /** @type {ApiCall} */
        const call = { method, params };
        calls.push(call);
        const entry = script.find((s) => (s.method === method || s.method === '*') && s.left > 0);
        if (entry) {
          entry.left -= 1;
          return entry.responder(params, call);
        }
        if (/^(send|copy)/.test(method)) {
          nextMessageId += 1;
          return { message_id: nextMessageId };
        }
        return true;
      };
    },
  });

  return {
    api: /** @type {import('../../tgcloud/lib/relay.js').Api} */ (api),
    calls,
    on(method, responder, times = Infinity) {
      script.push({ method, responder, left: times });
    },
    fail(method, code, description, parameters, times = Infinity) {
      script.push({
        method,
        left: times,
        responder: () => {
          throw new BotApiError(method, { error_code: code, description, parameters });
        },
      });
    },
    clear() {
      calls.length = 0;
      script = [];
    },
  };
}

const fakeApi = createApi();
let current = openDb();

/** The handlers' Bot API: the shared recording fake. */
export const api = fakeApi.api;

/**
 * The handlers' database: delegates to the database of the latest `reset()`.
 * @type {import('../../tgcloud/lib/store.js').Db}
 */
export const db = {
  run: (query, params) => current.run(query, params),
  all: (query, params) => current.all(query, params),
  get: (query, params) => current.get(query, params),
};

/**
 * Test controls for the shared fakes.
 */
export const fake = {
  /** Recorded Bot API calls since the last reset. */
  calls: fakeApi.calls,
  on: fakeApi.on,
  fail: fakeApi.fail,
  /**
   * Starts over with an empty database and no recorded or scripted calls.
   * @returns {import('./sqlite.js').TestDb} the new database
   */
  reset() {
    fakeApi.clear();
    current = openDb();
    return current;
  },
  /** @returns {import('./sqlite.js').TestDb} the current database */
  db() {
    return current;
  },
};
