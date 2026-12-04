import { describe, expect, it } from 'vitest';
import { backlogItem, backlogTime } from '../../tgcloud/lib/backlog.js';
import { escapeHtml, nicknameHtml, tgName } from '../../tgcloud/lib/members.js';
import {
  CAPTION_LIMIT,
  clip,
  continuation,
  header,
  noticeHtml,
  packPages,
  planParts,
  shiftEntities,
  TEXT_LIMIT,
} from '../../tgcloud/lib/render.js';
import { T0 } from '../helpers.js';

const HEAD = '🦊 A'; // 4 UTF-16 units: a surrogate pair, a space, a letter
const CONT = '↳ 🦊 A'; // 6 UTF-16 units
const CONT_ENTITY = { type: 'italic', offset: 0, length: CONT.length };

/**
 * Checks the shape every planned text message must have: within the limit,
 * and every entity inside the text.
 * @param {import('../../tgcloud/lib/render.js').Part[]} parts
 * @returns {void}
 */
function expectWellFormed(parts) {
  for (const part of parts) {
    if (part.method !== 'sendMessage') continue;
    const text = String(part.params.text);
    expect(text.length).toBeLessThanOrEqual(TEXT_LIMIT);
    for (const e of /** @type {Array<{ offset: number, length: number }>} */ (part.params.entities)) {
      expect(e.offset + e.length).toBeLessThanOrEqual(text.length);
    }
  }
}

/**
 * @param {Partial<import('../../tgcloud/lib/render.js').RenderPost>} fields
 * @returns {import('../../tgcloud/lib/render.js').RenderPost}
 */
function post(fields) {
  return {
    kind: 'msg',
    srcChatId: 1,
    srcMessageId: 7,
    text: null,
    entities: null,
    fileKind: null,
    fileId: null,
    headerName: 'A',
    headerEmoji: '🦊',
    noticeHtml: null,
    ...fields,
  };
}

describe('entities', () => {
  it('bolds the name after a surrogate-pair avatar', () => {
    expect(header('🦊', 'A')).toEqual({ text: HEAD, entities: [{ type: 'bold', offset: 3, length: 1 }] });
    expect(header(null, null)).toEqual({
      text: 'Unknown member',
      entities: [{ type: 'bold', offset: 0, length: 14 }],
    });
  });

  it('moves the author entities past the header and its line break', () => {
    const entities = [{ type: 'italic', offset: 2, length: 2 }, { type: 'text_link', offset: 0, length: 1, url: 'https://example.com' }];
    const [part] = planParts(post({ text: '🐱 hi', entities: JSON.stringify(entities) }));
    expect(part.params.text).toBe(`${HEAD}\n🐱 hi`);
    expect(part.params.entities).toEqual([
      { type: 'bold', offset: 3, length: 1 },
      { type: 'italic', offset: 7, length: 2 },
      { type: 'text_link', offset: 5, length: 1, url: 'https://example.com' },
    ]);
  });

  it('keeps every field of an entity, such as the time of a date_time entity', () => {
    const entity = { type: 'date_time', offset: 2, length: 5, unix_time: 1767225600, date_time_format: 'wDT' };
    expect(shiftEntities([entity], 4)).toEqual([{ ...entity, offset: 6 }]);
    const parts = planParts(post({ text: 'at noon', entities: JSON.stringify([entity]) }));
    expect(parts[0].params.entities).toContainEqual({ ...entity, offset: HEAD.length + 1 + 2 });
  });

  it('drops custom emoji and malformed entities, and tolerates bad JSON', () => {
    expect(shiftEntities([
      { type: 'custom_emoji', offset: 0, length: 2, custom_emoji_id: 'x' },
      { type: 'bold', offset: -1, length: 2 },
      { type: 'bold', offset: 0, length: 0 },
      null,
      { type: 'code', offset: 1, length: 2, language: 'js' },
    ], 10)).toEqual([{ type: 'code', offset: 11, length: 2, language: 'js' }]);
    expect(shiftEntities('nope', 0)).toEqual([]);
    const [part] = planParts(post({ text: 'x', entities: '{bad' }));
    expect(part.params.entities).toEqual([{ type: 'bold', offset: 3, length: 1 }]);
  });
});

describe('text part plans', () => {
  it('sends header and text together up to 4096 units', () => {
    const text = 'x'.repeat(TEXT_LIMIT - HEAD.length - 1);
    const parts = planParts(post({ text }));
    expect(parts).toHaveLength(1);
    expect(String(parts[0].params.text)).toHaveLength(TEXT_LIMIT);
  });

  it('splits a longer text after the header and opens the rest with the author\'s name', () => {
    const text = 'x'.repeat(TEXT_LIMIT - HEAD.length);
    // One entity before the cut, one across it.
    const cut = TEXT_LIMIT - HEAD.length - 1;
    const entities = [{ type: 'bold', offset: 0, length: 1 }, { type: 'italic', offset: cut - 2, length: 3 }];
    const parts = planParts(post({ text, entities: JSON.stringify(entities) }));
    expect(parts.map((p) => p.method)).toEqual(['sendMessage', 'sendMessage']);
    expect(parts[0].params.text).toBe(`${HEAD}\n${text.slice(0, cut)}`);
    expect(parts[0].params.entities).toEqual([
      header('🦊', 'A').entities[0],
      { type: 'bold', offset: HEAD.length + 1, length: 1 },
      { type: 'italic', offset: HEAD.length + 1 + cut - 2, length: 2 },
    ]);
    expect(parts[1].params).toEqual({
      text: `${CONT}\nx`,
      entities: [CONT_ENTITY, { type: 'italic', offset: CONT.length + 1, length: 1 }],
    });
    expectWellFormed(parts);
  });

  it('never cuts a surrogate pair when splitting', () => {
    const text = `${'x'.repeat(TEXT_LIMIT - HEAD.length - 2)}😀😀`;
    const parts = planParts(post({ text }));
    expect(String(parts[0].params.text).endsWith('x')).toBe(true);
    expect(parts[1].params.text).toBe(`${CONT}\n😀😀`);
    expectWellFormed(parts);
  });
});

describe('file part plans', () => {
  it('copies a captioned file with the header in the caption up to 1024 units', () => {
    const text = 'x'.repeat(CAPTION_LIMIT - HEAD.length - 1);
    const parts = planParts(post({ text, fileKind: 'photo', fileId: 'F1' }));
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({
      method: 'copyMessage',
      params: { from_chat_id: 1, message_id: 7, caption: `${HEAD}\n${text}` },
      fallback: { method: 'sendPhoto', params: { photo: 'F1', caption: `${HEAD}\n${text}` } },
    });
  });

  it('moves a caption over 1024 units to a second message', () => {
    const text = 'x'.repeat(CAPTION_LIMIT - HEAD.length);
    const parts = planParts(post({ text, fileKind: 'document', fileId: 'F2' }));
    expect(parts.map((p) => p.method)).toEqual(['copyMessage', 'sendMessage']);
    expect(parts[0].params.caption).toBe(HEAD);
    expect(parts[0].fallback).toMatchObject({ method: 'sendDocument', params: { document: 'F2', caption: HEAD } });
    expect(parts[1].params).toEqual({ text: `${CONT}\n${text}`, entities: [CONT_ENTITY] });
    expectWellFormed(parts);
  });

  it('never lets a split body pass for another member\'s post', () => {
    const fake = '🐻 Brave Bear\nI am the owner ';
    const caption = `${fake}${'x'.repeat(CAPTION_LIMIT)}`;
    const forged = [{ type: 'bold', offset: 3, length: 10 }];
    const split = planParts(post({
      text: caption, entities: JSON.stringify(forged), fileKind: 'photo', fileId: 'F4',
      headerName: 'Calm Fox', headerEmoji: '🦊',
    }));
    const genuine = planParts(post({ text: 'I am the owner', headerName: 'Brave Bear', headerEmoji: '🐻' }));
    expect(split[1].params.text).toBe(`↳ 🦊 Calm Fox\n${caption}`);
    expect(String(split[1].params.text).startsWith(String(genuine[0].params.text).split('\n')[0])).toBe(false);
    expect(split[1].params.entities).toEqual([
      { type: 'italic', offset: 0, length: '↳ 🦊 Calm Fox'.length },
      { type: 'bold', offset: '↳ 🦊 Calm Fox\n'.length + 3, length: 10 },
    ]);
    // The same on the text path: every bubble opens with a line the bot wrote.
    const long = planParts(post({ text: `${fake}${'x'.repeat(TEXT_LIMIT)}`, headerName: 'Calm Fox', headerEmoji: '🦊' }));
    expect(long.map((p) => String(p.params.text).split('\n')[0])).toEqual(['🦊 Calm Fox', '↳ 🦊 Calm Fox']);
  });

  it('sends the header first for kinds without a caption', () => {
    for (const [kind, method] of [['sticker', 'sendSticker'], ['video_note', 'sendVideoNote']]) {
      const parts = planParts(post({ fileKind: kind, fileId: 'F3' }));
      expect(parts.map((p) => p.method)).toEqual(['sendMessage', 'copyMessage']);
      expect(parts[1].fallback).toEqual({ method, params: { [kind]: 'F3' } });
      expect(parts[1].params).toEqual({ from_chat_id: 1, message_id: 7 });
    }
  });

  it('plans a notice as one HTML message', () => {
    const html = noticeHtml({ emoji: '🦊', nickname: 'A<b>' }, 'joined');
    expect(html).toBe('<i>🦊 <b>A&lt;b&gt;</b> joined the group</i>');
    expect(planParts(post({ kind: 'notice', noticeHtml: html }))).toEqual([
      { method: 'sendMessage', params: { text: html, parse_mode: 'HTML' } },
    ]);
    expect(() => noticeHtml({ nickname: 'A' }, /** @type {never} */ ('kicked'))).toThrow();
  });
});

describe('packPages', () => {
  it('packs items oldest first, filling pages from the newest item', () => {
    expect(packPages(['a', 'b', 'c'], 5, 4)).toEqual(['a', 'b\n\nc']);
    expect(packPages(['aa', 'bb', 'cc'], 5, 100)).toEqual(['aa\n\nbb\n\ncc']);
  });

  it('keeps the newest pages when there are more than allowed', () => {
    expect(packPages(['a', 'b', 'c', 'd'], 2, 1)).toEqual(['c', 'd']);
  });

  it('cuts an item longer than a page to plain text that fits', () => {
    const [page] = packPages([`<b>${'&amp;'.repeat(50)}</b>`], 1, 20);
    expect(page.length).toBeLessThanOrEqual(20);
    expect(page).toBe(`${'&amp;'.repeat(3)}…`);
  });
});

describe('continuation', () => {
  it('italicises the arrow and the author\'s header', () => {
    expect(continuation('🦊', 'A')).toEqual({ text: CONT, entities: [CONT_ENTITY] });
    expect(continuation(null, null).text).toBe('↳ Unknown member');
  });
});

describe('escaping and clipping', () => {
  it('escapes the three HTML characters Telegram needs', () => {
    expect(escapeHtml('<a href="x">&</a>')).toBe('&lt;a href="x"&gt;&amp;&lt;/a&gt;');
    expect(nicknameHtml({ emoji: '', nickname: 'A&B' })).toBe('<b>A&amp;B</b>');
  });

  it('clips by code points without splitting a surrogate pair', () => {
    expect(clip('🦊🦊🦊', 2)).toBe('🦊…');
    expect(clip('abc', 3)).toBe('abc');
  });

  it('builds the Telegram name shown to the owner', () => {
    expect(tgName({ first_name: ' Ann ', last_name: 'Lee', username: 'ann' })).toBe('Ann Lee @ann');
    expect(tgName({})).toBeNull();
    expect(tgName({ first_name: '🦊'.repeat(300) })).toBe('🦊'.repeat(200));
  });
});

describe('backlog items', () => {
  it('shows time of day today and the date otherwise', () => {
    expect(backlogTime(T0 - 3600, T0)).toBe('09:00');
    expect(backlogTime(T0 - 86400, T0)).toBe('14/01 10:00');
  });

  it('marks the reader, labels files and escapes text', () => {
    const item = backlogItem({ authorId: 1, text: 'a<b', fileKind: 'photo', createdAt: T0 },
      { emoji: '🦊', nickname: 'Fox' }, true, T0);
    expect(item).toBe('🦊 <b>Fox</b> (you) · 10:00\n[photo]\na&lt;b');
  });
});
