// Runs when a user blocks or unblocks the bot in their private chat. A block
// makes an active member blocked, and the others are told they left. An
// unblock changes nothing: the user sends /start to come back. Every
// invocation then drains the delivery queue.

import { api, db } from 'sdk';
import { blocked } from '../lib/members.js';
import { drainAndPrune, enqueueNotice, newBudget } from '../lib/relay.js';
import { errorCategory, markUpdate, recordError } from '../lib/store.js';

/**
 * Logs and records a failure by category only.
 * @param {unknown} err
 * @param {string} place
 * @param {number} now unix seconds
 * @returns {Promise<void>}
 */
async function fail(err, place, now) {
  const category = errorCategory(err);
  console.error(`${place} failed`, category);
  try {
    await recordError(db, category, place, now);
  } catch {
    // The database is what failed; the log line above is all that is left.
  }
}

/**
 * @param {{
 *   chat?: { id?: number, type?: string },
 *   new_chat_member?: { status?: string },
 * }} change the ChatMemberUpdated payload
 * @param {{ update?: { update_id?: number } }} [ctx]
 */
export default async function (change, ctx) {
  const chat = change?.chat;
  const userId = chat?.id;
  if (chat?.type !== 'private' || !Number.isSafeInteger(userId) || /** @type {number} */ (userId) <= 0) return;

  const clock = () => Date.now();
  const budget = newBudget(clock);
  const now = Math.floor(clock() / 1000);
  if (change.new_chat_member?.status === 'kicked') {
    try {
      const updateId = ctx?.update?.update_id;
      const fresh = !Number.isSafeInteger(updateId)
        || (await markUpdate(db, /** @type {number} */ (updateId), now));
      if (fresh) {
        await blocked({
          db,
          now,
          enqueueNotice: (member, kind) => enqueueNotice(db, member, kind, now),
        }, /** @type {number} */ (userId));
      }
    } catch (err) {
      await fail(err, 'my_chat_member', now);
    }
  }

  try {
    await drainAndPrune({ db, api, clock, budget });
  } catch (err) {
    await fail(err, 'drain', Math.floor(clock() / 1000));
  }
}
