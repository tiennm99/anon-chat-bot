// Nicknames of the anonymous chat: an emoji avatar and a name, shown as
// "🦊 Playful Fox". Members are matched by a key that ignores the avatar and
// letter case, so the database can keep names unique. Pure module: no SDK, no
// database; randomness is injected so tests are deterministic.

import { ANIMALS, TRAITS } from './words.js';

/** Most bytes (UTF-8) a nickname's name may take. */
export const MAX_NAME_BYTES = 64;

/** Most bytes (UTF-8) an avatar emoji may take. */
export const MAX_EMOJI_BYTES = 32;

/** Random candidates tried before falling back to numbered ones. */
const RANDOM_ATTEMPTS = 20;

/** Numbered candidates tried after the random ones. */
const NUMBERED_ATTEMPTS = 50;

/** Quote characters dropped around a name given to /setnickname. */
const QUOTES = /^["“”']+|["“”']+$/gu;

const LETTER_OR_DIGIT = /[\p{L}\p{Nd}]/u;

/**
 * @typedef {object} Nickname
 * @property {string} emoji avatar, "" when there is none
 * @property {string} name
 */

/**
 * @typedef {'ok' | 'taken' | 'stop'} TryStatus
 */

/**
 * What a try function reports for one candidate: `ok` accepts it, `taken`
 * asks for another, `stop` ends the search. `value` is passed back as is.
 * @template T
 * @typedef {object} TryResult
 * @property {TryStatus} status
 * @property {T} [value]
 */

/**
 * The outcome of {@link assign}: the last candidate tried and its result.
 * @template T
 * @typedef {object} AssignResult
 * @property {'ok' | 'stop'} status
 * @property {Nickname} nickname
 * @property {T} [value]
 */

/**
 * Picks one item of a non-empty list.
 * @template T
 * @param {ReadonlyArray<T>} list
 * @param {() => number} rand returns a number in [0, 1)
 * @returns {T}
 */
function pick(list, rand) {
  const i = Math.floor(rand() * list.length);
  return list[Math.min(Math.max(i, 0), list.length - 1)];
}

/**
 * Returns a random nickname, "Playful Fox" with the fox emoji.
 * @param {() => number} [rand] returns a number in [0, 1)
 * @returns {Nickname}
 */
export function generate(rand = Math.random) {
  const trait = pick(TRAITS, rand);
  const animal = pick(ANIMALS, rand);
  return { emoji: animal.emoji, name: `${trait} ${animal.name}` };
}

/**
 * Returns a name with a number after it, "Playful Fox 2".
 * @param {string} base
 * @param {number} n
 * @returns {string}
 */
export function numbered(base, n) {
  return `${base} ${n}`;
}

/**
 * Reports whether a string holds a letter or a decimal digit.
 * @param {string} s
 * @returns {boolean}
 */
function hasLetterOrDigit(s) {
  return LETTER_OR_DIGIT.test(s);
}

/**
 * Removes a leading avatar: a first word with no letter or digit.
 * @param {string} s
 * @returns {string} the rest, trimmed
 */
function withoutAvatar(s) {
  const t = s.trim();
  const space = t.indexOf(' ');
  if (space > 0 && !hasLetterOrDigit(t.slice(0, space))) return t.slice(space + 1).trim();
  return t;
}

/**
 * Returns the matching key of a nickname: trimmed, without a leading avatar
 * (so "🦊 Playful Fox" matches "Playful Fox"), NFC-normalised and lower-cased.
 * The key of a key is the key itself.
 * @param {string} name
 * @returns {string}
 */
export function nicknameKey(name) {
  return withoutAvatar(String(name ?? '')).normalize('NFC').toLowerCase();
}

/**
 * Returns a nickname as shown, the avatar in front: "🦊 Playful Fox", or the
 * name alone without one.
 * @param {{ emoji?: string | null, name: string }} nickname
 * @returns {string}
 */
export function display({ emoji, name }) {
  return emoji ? `${emoji} ${name}` : name;
}

/**
 * Splits "[emoji] [name]" as given to /setnickname. A first word with no
 * letter, digit or quote is the avatar; quotes around the name are dropped.
 * Either part may be missing: "🦊" gives only the emoji, "Fox" only the name
 * (`name` is then "" or `emoji` is absent).
 * @param {string} input
 * @returns {{ emoji?: string, name: string }}
 */
export function split(input) {
  let rest = String(input ?? '').trim();
  /** @type {string | undefined} */
  let emoji;
  const space = rest.indexOf(' ');
  const first = space < 0 ? rest : rest.slice(0, space);
  if (first !== '' && !hasLetterOrDigit(first) && !/["“”']/u.test(first)) {
    emoji = first;
    rest = space < 0 ? '' : rest.slice(space + 1);
  }
  const name = rest.trim().replace(QUOTES, '').trim().normalize('NFC');
  return emoji === undefined ? { name } : { emoji: emoji.normalize('NFC'), name };
}

/**
 * Counts the UTF-8 bytes of a string from its code points, without relying on
 * `TextEncoder`. A lone surrogate counts as 3 bytes, the size of the
 * replacement character an encoder would write.
 * @param {string} s
 * @returns {number}
 */
export function utf8Length(s) {
  let bytes = 0;
  for (const ch of s) {
    const cp = /** @type {number} */ (ch.codePointAt(0));
    if (cp < 0x80) bytes += 1;
    else if (cp < 0x800) bytes += 2;
    else if (cp < 0x10000) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/**
 * Checks a nickname. The name must hold a letter or digit and take at most
 * {@link MAX_NAME_BYTES} bytes; the emoji, when given, at most
 * {@link MAX_EMOJI_BYTES} bytes.
 * @param {{ emoji?: string | null, name: string }} nickname
 * @returns {null | 'empty' | 'name_too_long' | 'no_letters' | 'emoji_too_long'}
 *   null when valid, else the reason
 */
export function validate({ emoji, name }) {
  const n = typeof name === 'string' ? name : '';
  if (n.trim() === '') return 'empty';
  if (utf8Length(n) > MAX_NAME_BYTES) return 'name_too_long';
  if (!hasLetterOrDigit(nicknameKey(n))) return 'no_letters';
  if (emoji && utf8Length(emoji) > MAX_EMOJI_BYTES) return 'emoji_too_long';
  return null;
}

/**
 * Offers nicknames to `tryFn` until one is accepted: up to 20 random ones,
 * then up to 50 numbered ones ("Playful Fox 42", a random two-digit number).
 * `tryFn` should claim the candidate in one atomic step and report `taken`
 * when another member holds it; `ok` and `stop` end the search at once.
 * @template T
 * @param {(candidate: Nickname) => TryResult<T> | Promise<TryResult<T>>} tryFn
 * @param {() => number} [rand] returns a number in [0, 1)
 * @returns {Promise<AssignResult<T> | null>} null when every candidate was taken
 */
export async function assign(tryFn, rand = Math.random) {
  for (let i = 0; i < RANDOM_ATTEMPTS + NUMBERED_ATTEMPTS; i += 1) {
    const candidate = generate(rand);
    if (i >= RANDOM_ATTEMPTS) {
      candidate.name = numbered(candidate.name, 10 + Math.floor(rand() * 90));
    }
    const result = await tryFn(candidate);
    const status = result?.status;
    if (status === 'ok' || status === 'stop') {
      return { status, nickname: candidate, value: result.value };
    }
    if (status !== 'taken') {
      throw new Error(`nickname try returned an unknown status: ${String(status)}`);
    }
  }
  return null;
}
