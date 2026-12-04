// Tunable constants for the bot. No secrets or personal values live here:
// the owner is stored in the database by a CLI-only endpoint.

/**
 * Most members that may be active at once; the owner does not count.
 *
 * Coupled with {@link SEND_BUDGET}: one post fans out to up to
 * `MAX_ACTIVE_MEMBERS - 1` recipients, and each invocation sends at most
 * `SEND_BUDGET` copies, so a post reaches everyone over about
 * `ceil((MAX_ACTIVE_MEMBERS - 1) / SEND_BUDGET)` invocations. Raise or lower
 * the two together, from the measured per-invocation cost.
 */
export const MAX_ACTIVE_MEMBERS = 100;

/** Most Bot API calls one invocation makes, handler replies included. */
export const SEND_BUDGET = 25;

/** Wall-clock budget per invocation, used only when the clock advances. */
export const TIME_BUDGET_MS = 5000;

/** Seconds before a claimed delivery that was never finished may be claimed again. */
export const LEASE_S = 60;

/** Seconds after which an undelivered copy is marked expired. */
export const DELIVERY_TTL_S = 3600;

/** Send attempts per delivery before it is given up. */
export const MAX_ATTEMPTS = 5;

/** Pause between sends, applied only when `setTimeout` exists. */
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
