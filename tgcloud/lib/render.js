// How a stored post is shown to a recipient, and the text helpers around it.
// Pure module: it builds Bot API call plans and strings, and sends nothing.
// Lengths are counted in UTF-16 code units, as Telegram counts them.

import { escapeHtml, nicknameHtml } from './members.js';

/** Most UTF-16 units of a message text. */
export const TEXT_LIMIT = 4096;

/** Most UTF-16 units of a media caption. */
export const CAPTION_LIMIT = 1024;

/**
 * File kinds the relay accepts, in the order a message is checked for them.
 * `method` and `field` name the `send<kind>` call used when a copy fails.
 */
export const FILE_KINDS = Object.freeze([
  { kind: 'animation', method: 'sendAnimation', field: 'animation', caption: true, label: 'GIF' },
  { kind: 'photo', method: 'sendPhoto', field: 'photo', caption: true, label: 'photo' },
  { kind: 'document', method: 'sendDocument', field: 'document', caption: true, label: 'file' },
  { kind: 'video', method: 'sendVideo', field: 'video', caption: true, label: 'video' },
  { kind: 'audio', method: 'sendAudio', field: 'audio', caption: true, label: 'audio' },
  { kind: 'voice', method: 'sendVoice', field: 'voice', caption: true, label: 'voice message' },
  { kind: 'video_note', method: 'sendVideoNote', field: 'video_note', caption: false, label: 'video message' },
  { kind: 'sticker', method: 'sendSticker', field: 'sticker', caption: false, label: 'sticker' },
]);

/**
 * A Telegram message entity. Fields besides type, offset and length (url,
 * user, language, unix_time, date_time_format and any added later) are kept
 * as the author's message had them.
 * @typedef {{ type: string, offset: number, length: number } & Record<string, unknown>} Entity
 */

/**
 * One Bot API call of a delivery; `chat_id` is added by the sender. A copy
 * carries the `send<kind>` call to try when Telegram refuses the copy.
 * @typedef {object} Part
 * @property {string} method
 * @property {Record<string, unknown>} params
 * @property {{ method: string, params: Record<string, unknown> }} [fallback]
 */

/**
 * The stored post fields a delivery is rendered from.
 * @typedef {object} RenderPost
 * @property {'msg' | 'notice'} kind
 * @property {number | null} srcChatId
 * @property {number | null} srcMessageId
 * @property {string | null} text text or caption
 * @property {string | null} entities JSON array of the author's entities
 * @property {string | null} fileKind
 * @property {string | null} fileId
 * @property {string | null} headerName
 * @property {string | null} headerEmoji
 * @property {string | null} noticeHtml
 */

/**
 * Returns the length of a string in UTF-16 code units.
 * @param {string} s
 * @returns {number}
 */
export function utf16Length(s) {
  return String(s).length;
}

/**
 * Cuts a string to at most `max` code points, adding "…" when it was cut.
 * @param {string} s
 * @param {number} max
 * @returns {string}
 */
export function clip(s, max) {
  const points = Array.from(String(s));
  if (points.length <= max) return points.join('');
  return `${points.slice(0, Math.max(max - 1, 0)).join('')}…`;
}

/**
 * Returns the file kind entry for a kind name.
 * @param {string | null | undefined} kind
 * @returns {typeof FILE_KINDS[number] | undefined}
 */
export function fileKind(kind) {
  return FILE_KINDS.find((k) => k.kind === kind);
}

/**
 * Returns the bracketed label of a file kind, "[photo]".
 * @param {string | null | undefined} kind
 * @returns {string}
 */
export function fileLabel(kind) {
  return `[${fileKind(kind)?.label ?? 'file'}]`;
}

/**
 * Keeps the well-formed entities of a stored list and moves them right by
 * `shift` units. Custom emoji are dropped: bots may send them only in
 * special cases, and the emoji's plain fallback stays in the text.
 * @param {unknown} entities parsed JSON, expected an array
 * @param {number} shift
 * @returns {Entity[]}
 */
export function shiftEntities(entities, shift) {
  return sliceEntities(entities, 0, Infinity, shift);
}

/**
 * Keeps the well-formed entities of a stored list that overlap the units
 * `[start, end)` of their text, cut to that range and moved by `shift`.
 * Custom emoji are dropped, as in {@link shiftEntities}.
 * @param {unknown} entities parsed JSON, expected an array
 * @param {number} start
 * @param {number} end
 * @param {number} shift
 * @returns {Entity[]}
 */
function sliceEntities(entities, start, end, shift) {
  if (!Array.isArray(entities)) return [];
  /** @type {Entity[]} */
  const out = [];
  for (const e of entities) {
    if (!e || typeof e !== 'object' || typeof e.type !== 'string' || e.type === 'custom_emoji') continue;
    if (!Number.isInteger(e.offset) || !Number.isInteger(e.length) || e.offset < 0 || e.length <= 0) continue;
    const from = Math.max(e.offset, start);
    const to = Math.min(e.offset + e.length, end);
    if (to <= from) continue;
    out.push({ ...e, offset: from + shift, length: to - from });
  }
  return out;
}

/**
 * Parses a stored entity list, tolerating bad JSON.
 * @param {string | null} json
 * @returns {unknown}
 */
function parseEntities(json) {
  if (!json) return [];
  try {
    return JSON.parse(json);
  } catch {
    return [];
  }
}

/**
 * Returns the nickname header, "🦊 Playful Fox", with a bold entity over the name.
 * @param {string | null} emoji
 * @param {string | null} name
 * @returns {{ text: string, entities: Entity[] }}
 */
export function header(emoji, name) {
  const nick = name || 'Unknown member';
  const prefix = emoji ? `${emoji} ` : '';
  return {
    text: `${prefix}${nick}`,
    entities: [{ type: 'bold', offset: utf16Length(prefix), length: utf16Length(nick) }],
  };
}

/**
 * Returns the line that opens every message after the first of a split
 * post, "↳ 🦊 Playful Fox" in italics. An author's own text never starts a
 * message, so a bubble cannot pass for another member's post.
 * @param {string | null} emoji
 * @param {string | null} name
 * @returns {{ text: string, entities: Entity[] }}
 */
export function continuation(emoji, name) {
  const text = `↳ ${header(emoji, name).text}`;
  return { text, entities: [{ type: 'italic', offset: 0, length: utf16Length(text) }] };
}

/**
 * Splits a body into text messages of at most {@link TEXT_LIMIT} units. The
 * first message starts with `first` and every later one with `next`, each
 * followed by a line break; the author's entities are cut and moved along.
 * A cut never separates a surrogate pair.
 * @param {{ text: string, entities: Entity[] }} first
 * @param {{ text: string, entities: Entity[] }} next
 * @param {string} body
 * @param {unknown} entities parsed JSON of the body's entities
 * @returns {Part[]}
 */
function splitBody(first, next, body, entities) {
  /** @type {Part[]} */
  const parts = [];
  let pos = 0;
  do {
    const lead = parts.length === 0 ? first : next;
    const prefix = `${lead.text}\n`;
    let end = Math.min(pos + TEXT_LIMIT - utf16Length(prefix), body.length);
    if (end < body.length && end - 1 > pos && isLowSurrogate(body.charCodeAt(end))) end -= 1;
    parts.push({
      method: 'sendMessage',
      params: {
        text: prefix + body.slice(pos, end),
        entities: [...lead.entities, ...sliceEntities(entities, pos, end, utf16Length(prefix) - pos)],
      },
    });
    pos = end;
  } while (pos < body.length);
  return parts;
}

/**
 * Tells whether a UTF-16 unit is the second half of a surrogate pair.
 * @param {number} unit
 * @returns {boolean}
 */
function isLowSurrogate(unit) {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/**
 * Returns the HTML of a join, return or leave notice.
 * @param {{ emoji?: string | null, nickname: string }} member
 * @param {import('./members.js').NoticeKind} kind
 * @returns {string}
 */
export function noticeHtml(member, kind) {
  const what = { joined: 'joined the group', returned: 'returned to the group', left: 'left the group' }[kind];
  if (!what) throw new Error(`unknown notice kind: ${kind}`);
  return `<i>${nicknameHtml(member)} ${what}</i>`;
}

/**
 * Plans the Bot API calls that deliver one post: the header and the content
 * in one message when they fit. Otherwise the header comes first and every
 * later message opens with a {@link continuation} line naming the author.
 * @param {RenderPost} post
 * @returns {Part[]}
 */
export function planParts(post) {
  if (post.kind === 'notice') {
    return [{ method: 'sendMessage', params: { text: post.noticeHtml ?? '', parse_mode: 'HTML' } }];
  }
  const head = header(post.headerEmoji, post.headerName);
  const body = post.text ?? '';
  const joined = body === '' ? head.text : `${head.text}\n${body}`;
  const authorEntities = parseEntities(post.entities);
  const joinedEntities = [...head.entities, ...shiftEntities(authorEntities, utf16Length(head.text) + 1)];
  const cont = continuation(post.headerEmoji, post.headerName);
  const headerMessage = { method: 'sendMessage', params: { text: head.text, entities: head.entities } };

  const file = fileKind(post.fileKind);
  if (!file) {
    if (utf16Length(joined) <= TEXT_LIMIT) {
      return [{ method: 'sendMessage', params: { text: joined, entities: joinedEntities } }];
    }
    return splitBody(head, cont, body, authorEntities);
  }

  const source = { from_chat_id: post.srcChatId, message_id: post.srcMessageId };
  if (!file.caption) {
    return [headerMessage, {
      method: 'copyMessage',
      params: source,
      fallback: { method: file.method, params: { [file.field]: post.fileId } },
    }];
  }

  const fits = utf16Length(joined) <= CAPTION_LIMIT;
  const caption = fits
    ? { caption: joined, caption_entities: joinedEntities }
    : { caption: head.text, caption_entities: head.entities };
  /** @type {Part[]} */
  const parts = [{
    method: 'copyMessage',
    params: { ...source, ...caption },
    fallback: { method: file.method, params: { [file.field]: post.fileId, ...caption } },
  }];
  if (!fits) parts.push(...splitBody(cont, cont, body, authorEntities));
  return parts;
}

/**
 * Packs HTML items, oldest first, into messages of at most `limit` UTF-16
 * units each, joined by blank lines, keeping at most `maxPages` messages
 * counted from the newest item. An item longer than a page is cut.
 * @param {ReadonlyArray<string>} items
 * @param {number} maxPages
 * @param {number} [limit]
 * @returns {string[]} pages, oldest first
 */
export function packPages(items, maxPages, limit = TEXT_LIMIT) {
  /** @type {string[]} */
  const pages = [];
  let page = '';
  for (let i = items.length - 1; i >= 0 && pages.length < maxPages; i -= 1) {
    let item = items[i];
    // An escaped code point takes at most 5 units ("&amp;"), so this fits.
    if (utf16Length(item) > limit) item = escapeHtml(clip(stripTags(item), Math.floor(limit / 5)));
    const next = page === '' ? item : `${item}\n\n${page}`;
    if (utf16Length(next) <= limit) {
      page = next;
      continue;
    }
    pages.unshift(page);
    page = item;
  }
  if (page !== '' && pages.length < maxPages) pages.unshift(page);
  return pages;
}

/**
 * Removes HTML tags and decodes the three escapes {@link escapeHtml} writes.
 * @param {string} html
 * @returns {string}
 */
function stripTags(html) {
  return html.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
