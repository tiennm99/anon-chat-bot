// The owner's /stats: chat messages and commands per user, members per
// status and the delivery queue's health. No SDK import: the database and
// the reply sender are injected.

import { STATS_DEFAULT_DAYS, STATS_MAX_DAYS } from './config.js';
import { escapeHtml } from './members.js';
import { clip } from './render.js';
import { getSetting, MEMBER_STATUSES, queueHealth, statusCounts, usageTotals } from './store.js';
import { dayKey, localStamp, offsetLabel } from './time.js';

/** Rows shown per table; the rest is summed up as "… and N more." */
const TOP = 15;

/** Width of the name column, in characters. */
const NAME_WIDTH = 18;

/** Commands listed per user; the rest is summed up as "+N more". */
const SUBS_SHOWN = 3;

/** Width of the per-command column, in characters. */
const SUB_WIDTH = 26;

const DAY_S = 86400;

export const STATS_USAGE = `Usage: /stats [days] (default ${STATS_DEFAULT_DAYS}, 0 = all kept data, `
  + `at most ${STATS_MAX_DAYS})`;

/**
 * Reads the days argument: none means {@link STATS_DEFAULT_DAYS}; 0 and
 * anything above {@link STATS_MAX_DAYS} mean {@link STATS_MAX_DAYS}, since
 * older usage is pruned.
 * @param {string} args
 * @returns {{ days: number, all: boolean } | null} null when not a whole number
 */
export function parseDays(args) {
  if (args === '') return { days: STATS_DEFAULT_DAYS, all: false };
  if (!/^[0-9]{1,5}$/.test(args)) return null;
  const n = Number(args);
  if (n === 0) return { days: STATS_MAX_DAYS, all: true };
  return { days: Math.min(n, STATS_MAX_DAYS), all: false };
}

/**
 * Returns the first day counted for the last `days` days, today included.
 * @param {number} now unix seconds
 * @param {number} days at least 1
 * @returns {string} YYYY-MM-DD
 */
export function fromDay(now, days) {
  return dayKey(now - (days - 1) * DAY_S);
}

/**
 * Pads a cell on the right to a width in characters.
 * @param {string} s
 * @param {number} n
 * @returns {string}
 */
function padRight(s, n) {
  return s + ' '.repeat(Math.max(0, n - Array.from(s).length));
}

/**
 * Pads a cell on the left to a width in characters.
 * @param {string} s
 * @param {number} n
 * @returns {string}
 */
function padLeft(s, n) {
  return ' '.repeat(Math.max(0, n - Array.from(s).length)) + s;
}

/**
 * Renders one usage table: a bold title and a fixed-width table in `<pre>`.
 * Users show by Telegram name; ids are never shown.
 * @param {string} title
 * @param {string} countCol
 * @param {import('./store.js').UsageTotal[]} totals most used first
 * @param {boolean} withSubs add the per-command breakdown
 * @returns {string}
 */
export function usageTable(title, countCol, totals, withSubs) {
  const head = `<b>${escapeHtml(title)}</b>`;
  if (totals.length === 0) return `${head}\nNone.`;
  const shown = totals.slice(0, TOP);
  const countWidth = Math.max(countCol.length, ...shown.map((t) => String(t.count).length));
  const rankWidth = String(shown.length).length;
  /**
   * @param {string} rank
   * @param {string} name
   * @param {string} count
   * @param {string} sub
   * @returns {string}
   */
  const row = (rank, name, count, sub) => {
    let line = `${padRight(rank, rankWidth)}  ${padRight(clip(name, NAME_WIDTH), NAME_WIDTH)}  ${padLeft(count, countWidth)}`;
    if (withSubs) line += `  ${clip(sub, SUB_WIDTH)}`;
    return line.trimEnd();
  };
  const lines = [row('#', 'User', countCol, 'Command')];
  shown.forEach((t, i) => {
    const subs = Object.entries(t.subs)
      .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
      .map(([s, n]) => `${s} ${n}`);
    if (subs.length > SUBS_SHOWN) subs.splice(SUBS_SHOWN, subs.length, `+${subs.length - SUBS_SHOWN} more`);
    const name = t.tgName?.trim() || '(unknown)';
    lines.push(row(String(i + 1), name, String(t.count), subs[0] ?? ''));
    for (const s of subs.slice(1)) lines.push(row('', '', '', s));
  });
  let out = `${head}\n<pre>${escapeHtml(lines.join('\n'))}</pre>`;
  if (totals.length > shown.length) out += `\n… and ${totals.length - shown.length} more.`;
  return out;
}

/**
 * Formats an age in seconds, as "5m", "2h 3m" or "45s".
 * @param {number} s
 * @returns {string}
 */
function age(s) {
  const v = Math.max(0, Math.floor(s));
  if (v < 60) return `${v}s`;
  if (v < 3600) return `${Math.floor(v / 60)}m`;
  return `${Math.floor(v / 3600)}h ${Math.floor((v % 3600) / 60)}m`;
}

/**
 * Renders the stored `last_error` setting.
 * @param {string | null} raw JSON `{ category, place, at }`
 * @returns {string} HTML
 */
function lastError(raw) {
  if (!raw) return 'none';
  try {
    const e = JSON.parse(raw);
    const t = localStamp(Number(e.at));
    return `${escapeHtml(String(e.category))} in ${escapeHtml(String(e.place))}, `
      + `${t.day}/${t.month} ${t.time}`;
  } catch {
    return 'unreadable';
  }
}

/**
 * Builds the /stats reply.
 * @param {import('./store.js').Db} db
 * @param {number} now unix seconds
 * @param {{ days: number, all: boolean }} period
 * @returns {Promise<string>} HTML
 */
export async function statsText(db, now, period) {
  const from = fromDay(now, period.days);
  const today = dayKey(now);
  // One query at a time: the platform documents no concurrent queries.
  const chat = await usageTotals(db, 'chat', from);
  const commands = await usageTotals(db, 'command', from);
  const statuses = await statusCounts(db);
  const queue = await queueHealth(db);
  const error = await getSetting(db, 'last_error');
  let label = `Last ${period.days} days`;
  if (period.all) label = `All kept data (last ${STATS_MAX_DAYS} days)`;
  else if (period.days === 1) label = 'Today';
  const oldest = queue.oldestOpenAt === null ? '' : `, oldest ${age(now - queue.oldestOpenAt)}`;
  return [
    `📊 <b>Stats</b> · ${escapeHtml(label)} · today ${today} (${offsetLabel()})`,
    usageTable('Chat messages', 'Messages', chat, false),
    usageTable('Bot commands', 'Total', commands, true),
    `<b>Members</b>\n${MEMBER_STATUSES.map((s) => `${s} ${statuses[s] ?? 0}`).join(' · ')}`,
    `<b>Delivery queue</b>\npending ${queue.open}${oldest} · failed ${queue.failed}\n`
      + `last error: ${lastError(error)}`,
  ].join('\n\n');
}

/**
 * Handles /stats [days].
 * @param {{ db: import('./store.js').Db, now: number, reply: import('./members.js').Reply }} deps
 * @param {string} args
 * @returns {Promise<void>}
 */
export async function stats(deps, args) {
  const period = parseDays(args);
  if (!period) {
    await deps.reply(escapeHtml(STATS_USAGE));
    return;
  }
  await deps.reply(await statsText(deps.db, deps.now, period));
}
