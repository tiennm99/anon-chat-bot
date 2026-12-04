// Runs on each `message` update. Only a user's private chat with the bot
// counts. The sender's Telegram name is kept current, and /start and /stop
// are handled; each command update runs at most once, even when redelivered.

import { api, db } from 'sdk';
import { start, stop, tgName } from '../lib/members.js';
import {
  errorCategory,
  getOwnerId,
  markUpdate,
  pruneUpdates,
  recordError,
  refreshTgName,
} from '../lib/store.js';

/** A command at the start of a text: name, optional `@bot`, optional arguments. */
const COMMAND = /^\/([A-Za-z0-9_]{1,32})(?:@(\S+))?(?:\s+([\s\S]*))?$/;

/**
 * Splits a command text. A command addressed to a bot by `@username` is not
 * handled here.
 * @param {unknown} text
 * @returns {{ name: string, args: string } | null}
 */
function parseCommand(text) {
  if (typeof text !== 'string') return null;
  const m = COMMAND.exec(text);
  if (!m || m[2] !== undefined) return null;
  return { name: m[1].toLowerCase(), args: (m[3] ?? '').trim() };
}

/**
 * @param {{
 *   chat?: { id?: number, type?: string },
 *   from?: { id?: number, is_bot?: boolean, first_name?: string, last_name?: string, username?: string },
 *   text?: string,
 * }} message
 * @param {{ update?: { update_id?: number } }} [ctx]
 */
export default async function (message, ctx) {
  const chat = message?.chat;
  const from = message?.from;
  if (chat?.type !== 'private' || !from || from.is_bot) return;
  const userId = from.id;
  if (!Number.isSafeInteger(userId) || userId <= 0 || userId !== chat.id) return;

  const now = Math.floor(Date.now() / 1000);
  try {
    const name = tgName(from);
    await refreshTgName(db, userId, name);

    const command = parseCommand(message.text);
    if (!command || (command.name !== 'start' && command.name !== 'stop')) return;

    const updateId = ctx?.update?.update_id;
    if (Number.isSafeInteger(updateId)) {
      if (!(await markUpdate(db, /** @type {number} */ (updateId), now))) return;
      await pruneUpdates(db, now);
    }

    const deps = {
      db,
      now,
      ownerId: await getOwnerId(db),
      // Notices and the backlog are not sent yet: both hooks do nothing.
      enqueueNotice: async () => {},
      sendBacklog: async () => {},
      /** @param {string} html */
      reply: async (html) => {
        await api.sendMessage({
          chat_id: userId,
          text: html,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
        });
      },
    };
    if (command.name === 'start') await start(deps, userId, name);
    else await stop(deps, userId);
  } catch (err) {
    const category = errorCategory(err);
    console.error('message handler failed', category);
    try {
      await recordError(db, category, 'message', now);
    } catch {
      // The database is what failed; the log line above is all that is left.
    }
  }
}
