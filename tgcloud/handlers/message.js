// Runs on each `message` update. Only a user's private chat with the bot
// counts. The sender's Telegram name is kept current; a known command is
// handled at most once per update even when redelivered; any other text
// starting with "/" is ignored; everything else goes to the relay. Every
// invocation then drains the delivery queue with what is left of its budget.

import { api, db } from 'sdk';
import { sendBacklog } from '../lib/backlog.js';
import { parseCommand } from '../lib/commands.js';
import { STATS_MAX_DAYS } from '../lib/config.js';
import {
  activeMember,
  help,
  newNickname,
  showNickname,
  start,
  stop,
  tgName,
} from '../lib/members.js';
import { ban, setNickname, unban, whois } from '../lib/moderation.js';
import { charge, drainAndPrune, enqueueNotice, intake, newBudget } from '../lib/relay.js';
import { stats } from '../lib/stats.js';
import {
  countUsage,
  errorCategory,
  getOwnerId,
  markUpdate,
  pruneUpdates,
  pruneUsage,
  recordError,
  refreshTgName,
  setSetting,
} from '../lib/store.js';
import { dayKey } from '../lib/time.js';

/** Commands that need an active member. */
const MEMBER_ONLY = new Set(['messages', 'nickname', 'newnickname']);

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
 * Returns the seconds a 429 asks to wait, at least one.
 * @param {unknown} err
 * @returns {number}
 */
function retryAfter(err) {
  const value = Number(/** @type {{ parameters?: { retry_after?: unknown } } | null} */ (err)?.parameters?.retry_after);
  return Number.isFinite(value) && value > 0 ? Math.ceil(value) : 1;
}

/**
 * Returns the sender every command message goes through. Each send takes one
 * call from the invocation's budget; with no call or time left it sends
 * nothing and resolves false. A 429 stores `throttle_until`, and from then on
 * nothing more is sent in this invocation, the drain included. Any other
 * failure throws.
 * @param {import('../lib/relay.js').Budget} budget
 * @param {() => number} clock returns epoch milliseconds
 * @returns {(chatId: number, html: string) => Promise<boolean>}
 */
function newSender(budget, clock) {
  let throttled = false;
  return async (chatId, html) => {
    if (throttled || budget.calls <= 0 || clock() >= budget.deadline) return false;
    charge(budget);
    try {
      await api.sendMessage({
        chat_id: chatId,
        text: html,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
      return true;
    } catch (err) {
      if (/** @type {{ code?: unknown } | null} */ (err)?.code !== 429) throw err;
      throttled = true;
      const now = Math.floor(clock() / 1000);
      await setSetting(db, 'throttle_until', String(now + retryAfter(err)));
      return false;
    }
  };
}

/**
 * Handles a known command, once per update. An owner command from anyone
 * else is ignored without a reply. Each handled command counts one use.
 * @param {import('../lib/commands.js').ParsedCommand} command
 * @param {number} userId
 * @param {string | null} name
 * @param {{ budget: import('../lib/relay.js').Budget, clock: () => number, now: number }} run
 * @param {number | undefined} updateId
 * @returns {Promise<void>}
 */
async function runCommand(command, userId, name, run, updateId) {
  const { budget, clock, now } = run;
  const ownerId = await getOwnerId(db);
  if (command.scope === 'owner' && (ownerId === 0 || userId !== ownerId)) return;
  if (Number.isSafeInteger(updateId)) {
    if (!(await markUpdate(db, /** @type {number} */ (updateId), now))) return;
    await pruneUpdates(db, now);
  }
  const send = newSender(budget, clock);
  /** @type {import('../lib/members.js').Reply} */
  const reply = (html) => send(userId, html);
  const deps = {
    db,
    now,
    ownerId,
    reply,
    send,
    /**
     * @param {import('../lib/store.js').Member} member
     * @param {import('../lib/members.js').NoticeKind} kind
     * @returns {Promise<void>}
     */
    enqueueNotice: (member, kind) => enqueueNotice(db, member, kind, now),
    /**
     * @param {import('../lib/store.js').Member} member
     * @returns {Promise<void>}
     */
    sendBacklog: (member) => sendBacklog({ db, now, reply }, member.userId),
  };

  if (MEMBER_ONLY.has(command.name)) {
    const gate = await activeMember(db, userId);
    if (!gate.member) {
      await reply(gate.reason);
    } else if (command.name === 'messages') {
      await sendBacklog({ db, now, reply }, userId);
    } else if (command.name === 'nickname') {
      await showNickname(deps, gate.member);
    } else {
      await newNickname(deps, gate.member, command.args);
    }
  } else {
    switch (command.name) {
      case 'start': await start(deps, userId, name); break;
      case 'stop': await stop(deps, userId); break;
      case 'help': await help(deps, userId); break;
      case 'whois': await whois(deps, command.args); break;
      case 'ban': await ban(deps, command.args); break;
      case 'unban': await unban(deps, command.args); break;
      case 'setnickname': await setNickname(deps, command.args); break;
      case 'stats': await stats(deps, command.args); break;
      default: throw new Error(`command without a handler: ${command.name}`);
    }
  }
  await countUsage(db, dayKey(now), userId, 'command', command.name);
  await pruneUsage(db, dayKey(now - (STATS_MAX_DAYS - 1) * 86400));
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
        await runCommand(command, /** @type {number} */ (userId), name, { budget, clock, now }, ctx?.update?.update_id);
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
