// The relay: a member's message is stored once, a copy is queued for every
// other active member, and the queue is drained within one shared budget per
// invocation. The platform has no cron, queue or timers, so every invocation
// drains what it can; whatever does not fit waits for the next update or the
// CLI drain endpoint. No SDK import: the database, Bot API, clock and sleep
// are injected.

import {
  BACKLOG_SIZE,
  DELIVERY_TTL_S,
  LEASE_S,
  MAX_ATTEMPTS,
  SEND_BUDGET,
  SEND_GAP_MS,
  TIME_BUDGET_MS,
} from './config.js';
import { activeMember, blocked } from './members.js';
import { FILE_KINDS, noticeHtml, planParts } from './render.js';
import {
  claimDeliveries,
  countUsage,
  errorCategory,
  expireDeliveries,
  fanOut,
  finishDelivery,
  getSetting,
  insertPost,
  loadBatch,
  pruneRelay,
  recordError,
  releaseDeliveries,
  retryDelivery,
  setSetting,
} from './store.js';
import { dayKey } from './time.js';

/** @typedef {import('./store.js').Db} Db */
/** @typedef {import('./store.js').Member} Member */

/**
 * Calls a Bot API method by name; throws an error with `.code` on failure.
 * @typedef {Record<string, (params: Record<string, unknown>) => Promise<unknown>>} Api
 */

/**
 * The calls and time one invocation may still spend. Every Bot API call of
 * the invocation, handler replies included, takes one call from it.
 * @typedef {object} Budget
 * @property {number} calls Bot API calls left
 * @property {number} deadline epoch milliseconds after which nothing starts
 */

/**
 * What the relay needs from its caller.
 * @typedef {object} RelayDeps
 * @property {Db} db
 * @property {Api} api
 * @property {() => number} clock returns epoch milliseconds
 * @property {Budget} budget shared by the whole invocation
 * @property {((ms: number) => Promise<void>) | null} [sleep] pause between sends
 */

/**
 * What one drain did.
 * @typedef {object} DrainSummary
 * @property {number} sent
 * @property {number} skipped
 * @property {number} failed
 * @property {number} retried
 * @property {number} released
 */

export const MSG_UNSUPPORTED = 'Only text and files are supported.';
export const MSG_RETRY = 'Could not send it, try again.';

/** Message fields that carry content the relay refuses. */
const UNSUPPORTED = ['location', 'venue', 'poll', 'contact', 'dice', 'story', 'paid_media'];

/** Bot API errors that mean the recipient can no longer be reached. */
const GONE_400 = /chat not found|user is deactivated/i;

/**
 * Returns the budget of a new invocation.
 * @param {() => number} clock returns epoch milliseconds
 * @returns {Budget}
 */
export function newBudget(clock) {
  return { calls: SEND_BUDGET, deadline: clock() + TIME_BUDGET_MS };
}

/**
 * Takes one call from the budget for a call the handler makes anyway.
 * @param {Budget} budget
 * @returns {void}
 */
export function charge(budget) {
  budget.calls -= 1;
}

/**
 * Tells whether the budget still has a call and time left.
 * @param {Budget} budget
 * @param {() => number} clock
 * @returns {boolean}
 */
function hasRoom(budget, clock) {
  return budget.calls > 0 && clock() < budget.deadline;
}

/**
 * Converts epoch milliseconds to unix seconds.
 * @param {number} ms
 * @returns {number}
 */
function seconds(ms) {
  return Math.floor(ms / 1000);
}

/**
 * Pauses with `setTimeout`, used only where it exists.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function timerSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Returns the Bot API error code of a failure, or null.
 * @param {unknown} err
 * @returns {number | null}
 */
function apiCode(err) {
  const code = /** @type {{ code?: unknown } | null} */ (err)?.code;
  return Number.isInteger(code) ? /** @type {number} */ (code) : null;
}

/**
 * Tells whether a failure means the recipient blocked the bot or is gone.
 * @param {unknown} err
 * @returns {boolean}
 */
function isGone(err) {
  const code = apiCode(err);
  if (code === 403) return true;
  const description = /** @type {{ description?: unknown } | null} */ (err)?.description;
  return code === 400 && typeof description === 'string' && GONE_400.test(description);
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
 * Queues a join, return or leave notice about `member` for every other
 * active member. It writes to the database only.
 * @param {Db} db
 * @param {Member} member
 * @param {import('./members.js').NoticeKind} kind
 * @param {number} now unix seconds
 * @returns {Promise<void>}
 */
export async function enqueueNotice(db, member, kind, now) {
  const { id } = await insertPost(db, {
    kind: 'notice',
    authorId: member.userId,
    srcChatId: null,
    srcMessageId: null,
    text: null,
    entities: null,
    fileKind: null,
    fileId: null,
    headerName: member.nickname,
    headerEmoji: member.emoji || null,
    noticeHtml: noticeHtml(member, kind),
  }, now);
  await fanOut(db, id, member.userId);
}

/**
 * What a message carries, as far as the relay is concerned.
 * @typedef {{ type: 'ignore' } | { type: 'unsupported' }
 *   | { type: 'content', text: string | null, entities: unknown[] | null,
 *       fileKind: string | null, fileId: string | null }} Content
 */

/**
 * Sorts a message into relayed content, refused content or a message to
 * ignore (service messages and anything unknown).
 * @param {Record<string, unknown>} message
 * @returns {Content}
 */
export function classify(message) {
  for (const { kind } of FILE_KINDS) {
    const value = message[kind];
    if (!value) continue;
    const file = kind === 'photo' ? (Array.isArray(value) ? value[value.length - 1] : null) : value;
    if (!file || typeof file.file_id !== 'string') continue;
    return {
      type: 'content',
      text: typeof message.caption === 'string' ? message.caption : null,
      entities: Array.isArray(message.caption_entities) ? message.caption_entities : null,
      fileKind: kind,
      fileId: file.file_id,
    };
  }
  if (UNSUPPORTED.some((field) => message[field] != null)) return { type: 'unsupported' };
  if (typeof message.text === 'string' && message.text !== '') {
    return {
      type: 'content',
      text: message.text,
      entities: Array.isArray(message.entities) ? message.entities : null,
      fileKind: null,
      fileId: null,
    };
  }
  return { type: 'ignore' };
}

/**
 * Sets a reaction on the user's message, best-effort: a failure is ignored.
 * @param {RelayDeps} deps
 * @param {number} chatId
 * @param {number} messageId
 * @param {string} emoji
 * @returns {Promise<void>}
 */
async function react(deps, chatId, messageId, emoji) {
  charge(deps.budget);
  try {
    await deps.api.setMessageReaction({
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: 'emoji', emoji }],
    });
  } catch {
    // The reaction is a hint only; the reply or the stored post is what counts.
  }
}

/**
 * Refuses a message: 💔 on it and a reply that says why.
 * @param {RelayDeps} deps
 * @param {number} chatId
 * @param {number} messageId
 * @param {string} reason plain text
 * @returns {Promise<void>}
 */
async function refuse(deps, chatId, messageId, reason) {
  await react(deps, chatId, messageId, '💔');
  charge(deps.budget);
  await deps.api.sendMessage({ chat_id: chatId, text: reason });
}

/**
 * Relays a member's message that is not a command: stores it, queues a copy
 * for every other active member and reacts 👌. It does not drain.
 * @param {RelayDeps} deps
 * @param {{ chat: { id: number }, message_id: number, from: { id: number } } & Record<string, unknown>} message
 * @returns {Promise<void>}
 */
export async function intake(deps, message) {
  const { db } = deps;
  const chatId = message.chat.id;
  const messageId = message.message_id;
  const userId = message.from.id;
  const now = seconds(deps.clock());

  const gate = await activeMember(db, userId);
  if (!gate.member) {
    await refuse(deps, chatId, messageId, gate.reason);
    return;
  }
  const content = classify(message);
  if (content.type === 'ignore') return;
  if (content.type === 'unsupported') {
    await refuse(deps, chatId, messageId, MSG_UNSUPPORTED);
    return;
  }

  let created;
  try {
    const post = await insertPost(db, {
      kind: 'msg',
      authorId: userId,
      srcChatId: chatId,
      srcMessageId: messageId,
      text: content.text,
      entities: content.entities ? JSON.stringify(content.entities) : null,
      fileKind: content.fileKind,
      fileId: content.fileId,
      headerName: gate.member.nickname,
      headerEmoji: gate.member.emoji || null,
      noticeHtml: null,
    }, now);
    created = post.created;
    // Also on a redelivered message: the first run may have died before this.
    await fanOut(db, post.id, userId);
  } catch (err) {
    await recordError(db, errorCategory(err), 'intake', now);
    await refuse(deps, chatId, messageId, MSG_RETRY);
    return;
  }
  if (created) await countUsage(db, dayKey(now), userId, 'chat');
  await react(deps, chatId, messageId, '👌');
}

/**
 * The outcome of sending one delivery's parts.
 * @typedef {'sent' | 'stop' | 'throttle' | 'gone' | 'failed' | 'error'} SendOutcome
 */

/**
 * Sends one delivery's parts in order. A copy that Telegram refuses with a
 * 400 or 403 is retried once as `send<kind>` by the stored file id. A copy
 * also reads the author's chat, so its error cannot tell that the recipient
 * is gone; only the fallback's error, which involves the recipient alone,
 * decides that.
 * @param {RelayDeps & { sentAny: boolean }} ctx
 * @param {number} chatId
 * @param {import('./render.js').Part[]} parts
 * @returns {Promise<{ outcome: SendOutcome, err?: unknown }>}
 */
async function sendParts(ctx, chatId, parts) {
  for (const part of parts) {
    let err = await call(ctx, chatId, part);
    if (err === 'stop') return { outcome: 'stop' };
    const code = apiCode(err);
    if (err && part.fallback && (code === 400 || code === 403)) {
      err = await call(ctx, chatId, part.fallback);
      if (err === 'stop') return { outcome: 'stop' };
      if (err && apiCode(err) === 400 && !isGone(err)) return { outcome: 'failed', err };
    }
    if (!err) continue;
    if (apiCode(err) === 429) return { outcome: 'throttle', err };
    if (isGone(err)) return { outcome: 'gone', err };
    return { outcome: 'error', err };
  }
  return { outcome: 'sent' };
}

/**
 * Makes one Bot API call within the budget, after the send gap when timers
 * exist.
 * @param {RelayDeps & { sentAny: boolean }} ctx
 * @param {number} chatId
 * @param {{ method: string, params: Record<string, unknown> }} part
 * @returns {Promise<unknown>} 'stop' when the budget is spent, the error
 *   when the call failed, else null
 */
async function call(ctx, chatId, part) {
  if (!hasRoom(ctx.budget, ctx.clock)) return 'stop';
  if (ctx.sentAny && ctx.sleep && typeof setTimeout === 'function') await ctx.sleep(SEND_GAP_MS);
  charge(ctx.budget);
  ctx.sentAny = true;
  try {
    await ctx.api[part.method]({ chat_id: chatId, ...part.params });
    return null;
  } catch (err) {
    return err ?? new Error('Bot API call failed');
  }
}

/**
 * Sends queued deliveries until the budget or the queue runs out, or
 * Telegram asks to slow down. Claimed deliveries that were not sent go back
 * to pending without counting an attempt.
 * @param {RelayDeps} deps
 * @returns {Promise<DrainSummary>}
 */
export async function drain(deps) {
  const { db, budget, clock } = deps;
  /** @type {DrainSummary} */
  const summary = { sent: 0, skipped: 0, failed: 0, retried: 0, released: 0 };
  if (!hasRoom(budget, clock)) return summary;
  const throttle = Number(await getSetting(db, 'throttle_until'));
  if (Number.isFinite(throttle) && throttle > seconds(clock())) return summary;
  await expireDeliveries(db, seconds(clock()), LEASE_S, DELIVERY_TTL_S);

  const ctx = { ...deps, sleep: deps.sleep === undefined ? timerSleep : deps.sleep, sentAny: false };
  let stop = false;
  while (!stop && hasRoom(budget, clock)) {
    const claimedAt = seconds(clock());
    const ids = await claimDeliveries(db, claimedAt, LEASE_S, budget.calls);
    if (ids.length === 0) break;
    const unsent = new Set(ids);
    try {
      const rows = new Map((await loadBatch(db, ids)).map((r) => [r.id, r]));
      for (const id of ids) {
        const row = rows.get(id);
        const skip = !row
          || row.recipientStatus !== 'active'
          || (row.post.kind === 'msg' && row.authorStatus === 'banned');
        if (skip) {
          // A missing row means its post or recipient is gone: nothing to send.
          await finishDelivery(db, id, claimedAt, 'skipped', seconds(clock()));
          unsent.delete(id);
          summary.skipped += 1;
          continue;
        }
        if (row.attempts >= MAX_ATTEMPTS) {
          // Lease reclaims count as attempts: a copy whose send keeps hanging
          // the invocation is given up instead of being retried until the TTL.
          await finishDelivery(db, id, claimedAt, 'failed', seconds(clock()));
          unsent.delete(id);
          summary.failed += 1;
          continue;
        }
        const parts = planParts(row.post);
        if (budget.calls < parts.length) {
          stop = true;
          break;
        }
        const { outcome, err } = await sendParts(ctx, row.recipientId, parts);
        const now = seconds(clock());
        if (outcome === 'stop') {
          stop = true;
          break;
        }
        if (outcome === 'throttle') {
          await setSetting(db, 'throttle_until', String(now + retryAfter(err)));
          stop = true;
          break;
        }
        unsent.delete(id);
        if (outcome === 'sent') {
          await finishDelivery(db, id, claimedAt, 'sent', now);
          summary.sent += 1;
        } else if (outcome === 'gone') {
          await finishDelivery(db, id, claimedAt, 'skipped', now);
          summary.skipped += 1;
          await blocked({
            db,
            now,
            enqueueNotice: (member, kind) => enqueueNotice(db, member, kind, now),
          }, row.recipientId);
        } else {
          const attempts = row.attempts + 1;
          if (outcome === 'failed' || attempts >= MAX_ATTEMPTS) {
            await finishDelivery(db, id, claimedAt, 'failed', now);
            summary.failed += 1;
          } else {
            await retryDelivery(db, id, claimedAt, attempts, now + 2 ** attempts);
            summary.retried += 1;
          }
          await recordError(db, errorCategory(err), 'relay', now);
        }
      }
    } finally {
      if (unsent.size > 0) summary.released += await releaseDeliveries(db, [...unsent], claimedAt);
    }
  }
  return summary;
}

/**
 * The end of every invocation: drains with what is left of the budget, then
 * bounds the relay tables.
 * @param {RelayDeps} deps
 * @returns {Promise<DrainSummary>}
 */
export async function drainAndPrune(deps) {
  const summary = await drain(deps);
  await pruneRelay(deps.db, seconds(deps.clock()), BACKLOG_SIZE);
  return summary;
}
