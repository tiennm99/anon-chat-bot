// Tunable constants for the bot. No secrets or personal values live here:
// the owner is stored in the database by a CLI-only endpoint.

/**
 * Most members that may be active at once; the owner does not count.
 *
 * Coupled with {@link SEND_BUDGET}: one post fans out to up to
 * `MAX_ACTIVE_MEMBERS - 1` recipients, and each invocation sends at most
 * `SEND_BUDGET` copies, so a post reaches everyone over about
 * `ceil((MAX_ACTIVE_MEMBERS - 1) / SEND_BUDGET)` invocations (two for a full
 * group at the values below). Raise or lower the two together, from the
 * measured per-invocation cost.
 */
export const MAX_ACTIVE_MEMBERS = 100;

/**
 * Most Bot API calls one invocation makes, handler replies included. It
 * counts calls, not recipients: a two-part post costs two per recipient.
 *
 * Measured on the platform: an invocation is killed after about 30 s, a Bot
 * API call that reaches Telegram takes about 290 ms on average (stalls of
 * 1-3 s are occasional) and a DB write about 17 ms, so one delivered copy
 * costs about 0.31 s. 60 calls fit {@link TIME_BUDGET_MS} at that rate.
 */
export const SEND_BUDGET = 60;

/**
 * Wall-clock budget per invocation, checked before each claim and send.
 * `Date.now()` advances across awaited calls (not during pure CPU work), so
 * the check works between calls. About 10 s below the measured 30 s limit,
 * leaving room for one stalled call, releasing unsent claims and pruning.
 */
export const TIME_BUDGET_MS = 20000;

/** Seconds before a claimed delivery that was never finished may be claimed again. */
export const LEASE_S = 60;

/** Seconds after which an undelivered copy is marked expired. */
export const DELIVERY_TTL_S = 3600;

/** Send attempts per delivery before it is given up. */
export const MAX_ATTEMPTS = 5;

/**
 * Pause between sends, applied only when `setTimeout` exists. The platform
 * has no `setTimeout` today, so it is not applied there; sends are about
 * 300 ms apart anyway, far below Telegram's global limit of ~30 per second.
 */
export const SEND_GAP_MS = 35;

/** Nickname changes a member may make per local day. */
export const RENAMES_PER_DAY = 5;

/** Past nicknames kept per member. */
export const HISTORY_KEEP = 10;

/** Messages kept for the /messages backlog. */
export const BACKLOG_SIZE = 100;

/** Most messages /messages sends to page through the backlog. */
export const BACKLOG_MAX_PAGES = 5;

/** Characters of each backlog item shown before it is cut. */
export const BACKLOG_ITEM_MAX = 300;

/** Days /stats covers when no number is given. */
export const STATS_DEFAULT_DAYS = 30;

/** Most days /stats covers; usage older than this is pruned. */
export const STATS_MAX_DAYS = 90;

/** Fixed offset of the bot's local day from UTC, in minutes. */
export const UTC_OFFSET_MINUTES = 0;
