// Drives the real handlers through the `sdk` alias: a frozen clock, a fresh
// database per test, and helpers to build updates and read what was sent.

import { afterEach, beforeEach, vi } from 'vitest';
import handleMessage from '../../tgcloud/handlers/message.js';
import { setSetting } from '../../tgcloud/lib/store.js';
import { fake } from '../fakes/sdk.js';
import { T0 } from '../helpers.js';

export const OWNER = 9;

let nextUpdateId = 1;
let nextMessageId = 1;

/**
 * Resets the fakes and freezes `Date` (timers stay real, so the relay's
 * send gap still resolves). Call once at the top of a handler suite.
 * @returns {void}
 */
export function useHarness() {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0 * 1000);
    fake.reset();
    nextUpdateId = 1;
    nextMessageId = 1;
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

/** @returns {import('../fakes/sqlite.js').TestDb} the current test database */
export function db() {
  return fake.db();
}

/**
 * Stores the owner's id.
 * @param {number} [id]
 * @returns {Promise<void>}
 */
export function setOwner(id = OWNER) {
  return setSetting(fake.db(), 'owner_id', String(id));
}

/**
 * Builds a private-chat message from `userId`.
 * @param {number} userId
 * @param {Record<string, unknown>} fields text, caption, photo, ...
 * @returns {Record<string, unknown> & { message_id: number }}
 */
export function message(userId, fields) {
  return {
    message_id: nextMessageId++,
    chat: { id: userId, type: 'private' },
    from: { id: userId, is_bot: false, first_name: `User ${userId}` },
    date: T0,
    ...fields,
  };
}

/**
 * Runs the message handler on one update.
 * @param {Record<string, unknown>} msg
 * @param {number} [updateId] defaults to a new id
 * @returns {Promise<void>}
 */
export function deliver(msg, updateId = nextUpdateId++) {
  return handleMessage(/** @type {never} */ (msg), { update: { update_id: updateId } });
}

/**
 * Sends text from `userId` as a new update.
 * @param {number} userId
 * @param {string} text
 * @param {Record<string, unknown>} [extra]
 * @returns {Promise<void>}
 */
export function say(userId, text, extra = {}) {
  return deliver(message(userId, { text, ...extra }));
}

/** @returns {import('../fakes/sdk.js').ApiCall[]} calls recorded since the last reset */
export function calls() {
  return fake.calls;
}

/**
 * Texts sent to one chat with sendMessage, in order.
 * @param {number} chatId
 * @returns {string[]}
 */
export function textsTo(chatId) {
  return fake.calls
    .filter((c) => c.method === 'sendMessage' && c.params.chat_id === chatId)
    .map((c) => String(c.params.text));
}

/**
 * Drops the recorded calls, keeping the database.
 * @returns {void}
 */
export function clearCalls() {
  fake.calls.length = 0;
}

/**
 * Emoji reactions set on a chat's messages, in order.
 * @param {number} chatId
 * @returns {string[]}
 */
export function reactionsIn(chatId) {
  return fake.calls
    .filter((c) => c.method === 'setMessageReaction' && c.params.chat_id === chatId)
    .map((c) => /** @type {Array<{ emoji: string }>} */ (c.params.reaction)[0].emoji);
}

/**
 * Marks every queued delivery sent, so a test sees only its own sends.
 * @returns {Promise<void>}
 */
export async function settleQueue() {
  await fake.db().run("UPDATE deliveries SET state = 'sent', done_at = :t WHERE state IN ('pending','sending')",
    { ':t': T0 });
}
