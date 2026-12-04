// Runs on each `message` update. Only a user's private chat with the bot
// counts. The sender's Telegram name is kept current; /start and /stop are
// handled, each command update at most once even when redelivered; any other
// text starting with "/" is ignored; everything else goes to the relay. Every
// invocation then drains the delivery queue with what is left of its budget.

import { api, db } from 'sdk';
import { start, stop, tgName } from '../lib/members.js';
import { charge, drainAndPrune, enqueueNotice, intake, newBudget } from '../lib/relay.js';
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
 * Handles a command: /start and /stop, once per update.
 * @param {{ name: string }} command
 * @param {number} userId
 * @param {string | null} name
 * @param {import('../lib/relay.js').Budget} budget
 * @param {number} now unix seconds
 * @param {number | undefined} updateId
 * @returns {Promise<void>}
 */
async function runCommand(command, userId, name, budget, now, updateId) {
  if (command.name !== 'start' && command.name !== 'stop') return;
  if (Number.isSafeInteger(updateId)) {
    if (!(await markUpdate(db, /** @type {number} */ (updateId), now))) return;
    await pruneUpdates(db, now);
  }
  const deps = {
    db,
    now,
    ownerId: await getOwnerId(db),
    /**
     * @param {import('../lib/store.js').Member} member
     * @param {import('../lib/members.js').NoticeKind} kind
     * @returns {Promise<void>}
     */
    enqueueNotice: (member, kind) => enqueueNotice(db, member, kind, now),
    // The backlog is not sent on join yet: the hook does nothing.
    sendBacklog: async () => {},
    /** @param {string} html */
    reply: async (html) => {
      charge(budget);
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
}

/**
 * @param {{
 *   chat?: { id?: number, type?: string },
 *   from?: { id?: number, is_bot?: boolean, first_name?: string, last_name?: string, username?: string },
 *   message_id?: number,
 *   text?: string,
 * } & Record<string, unknown>} message
 * @param {{ update?: { update_id?: number } }} [ctx]
 */
export default async function (message, ctx) {
  const chat = message?.chat;
  const from = message?.from;
  if (chat?.type !== 'private' || !from || from.is_bot) return;
  const userId = from.id;
  if (!Number.isSafeInteger(userId) || /** @type {number} */ (userId) <= 0 || userId !== chat.id) return;
  if (!Number.isSafeInteger(message.message_id)) return;

  const clock = () => Date.now();
  const budget = newBudget(clock);
  const now = Math.floor(clock() / 1000);
  try {
    const name = tgName(from);
    await refreshTgName(db, /** @type {number} */ (userId), name);

    if (typeof message.text === 'string' && message.text.startsWith('/')) {
      // Text starting with "/" is never relayed; unknown commands get no reply.
      const command = parseCommand(message.text);
      if (command) {
        await runCommand(command, /** @type {number} */ (userId), name, budget, now, ctx?.update?.update_id);
      }
    } else {
      await intake({ db, api, clock, budget }, message);
    }
  } catch (err) {
    await fail(err, 'message', now);
  }

  try {
    await drainAndPrune({ db, api, clock, budget });
  } catch (err) {
    await fail(err, 'drain', Math.floor(clock() / 1000));
  }
}
