// Runs when a user blocks or unblocks the bot in their private chat. A block
// makes an active member blocked, and the others are told they left. An
// unblock changes nothing: the user sends /start to come back.

import { db } from 'sdk';
import { blocked } from '../lib/members.js';
import { errorCategory, markUpdate, recordError } from '../lib/store.js';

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
  if (change.new_chat_member?.status !== 'kicked') return;

  const now = Math.floor(Date.now() / 1000);
  try {
    const updateId = ctx?.update?.update_id;
    if (Number.isSafeInteger(updateId) && !(await markUpdate(db, /** @type {number} */ (updateId), now))) {
      return;
    }
    await blocked({
      db,
      now,
      // Notices are not sent yet: the hook does nothing.
      enqueueNotice: async () => {},
    }, /** @type {number} */ (userId));
  } catch (err) {
    const category = errorCategory(err);
    console.error('my_chat_member handler failed', category);
    try {
      await recordError(db, category, 'my_chat_member', now);
    } catch {
      // The database is what failed; the log line above is all that is left.
    }
  }
}
