// The bot's local calendar at a fixed offset from UTC. Pure module: the
// platform does not guarantee Intl time zones, so no tz database is used.

import { UTC_OFFSET_MINUTES } from './config.js';

const DAY_S = 86400;

/**
 * Returns the local date of a moment, as YYYY-MM-DD.
 * @param {number} now unix seconds
 * @param {number} [offsetMinutes] local offset from UTC
 * @returns {string}
 */
export function dayKey(now, offsetMinutes = UTC_OFFSET_MINUTES) {
  return new Date((now + offsetMinutes * 60) * 1000).toISOString().slice(0, 10);
}

/**
 * Returns the start of the local day that holds a moment.
 * @param {number} now unix seconds
 * @param {number} [offsetMinutes] local offset from UTC
 * @returns {number} unix seconds of local midnight
 */
export function localMidnight(now, offsetMinutes = UTC_OFFSET_MINUTES) {
  const shift = offsetMinutes * 60;
  const local = Math.floor(now) + shift;
  return local - (((local % DAY_S) + DAY_S) % DAY_S) - shift;
}
