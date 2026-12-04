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

/**
 * Returns the parts of a moment's local date and time, zero-padded.
 * @param {number} at unix seconds
 * @param {number} [offsetMinutes] local offset from UTC
 * @returns {{ year: string, month: string, day: string, time: string }} `time` is HH:MM
 */
export function localStamp(at, offsetMinutes = UTC_OFFSET_MINUTES) {
  const iso = new Date((Math.floor(at) + offsetMinutes * 60) * 1000).toISOString();
  return { year: iso.slice(0, 4), month: iso.slice(5, 7), day: iso.slice(8, 10), time: iso.slice(11, 16) };
}

/**
 * Names the local offset, as "UTC+07:00".
 * @param {number} [offsetMinutes] local offset from UTC
 * @returns {string}
 */
export function offsetLabel(offsetMinutes = UTC_OFFSET_MINUTES) {
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
