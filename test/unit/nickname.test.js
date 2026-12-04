import { describe, expect, it } from 'vitest';
import {
  assign,
  display,
  generate,
  MAX_EMOJI_BYTES,
  MAX_NAME_BYTES,
  nicknameKey,
  split,
  utf8Length,
  validate,
} from '../../tgcloud/lib/nickname.js';
import { ANIMALS, TRAITS } from '../../tgcloud/lib/words.js';
import { sequence } from '../helpers.js';

describe('word lists', () => {
  it('has at least 40 animals with unique names and emoji', () => {
    expect(ANIMALS.length).toBeGreaterThanOrEqual(40);
    expect(new Set(ANIMALS.map((a) => a.name)).size).toBe(ANIMALS.length);
    expect(new Set(ANIMALS.map((a) => a.emoji)).size).toBe(ANIMALS.length);
  });

  it('has at least 60 unique traits', () => {
    expect(TRAITS.length).toBeGreaterThanOrEqual(60);
    expect(new Set(TRAITS).size).toBe(TRAITS.length);
  });

  it('keeps every word NFC, Title Case and free of joiners', () => {
    for (const word of [...TRAITS, ...ANIMALS.map((a) => a.name)]) {
      expect(word.normalize('NFC')).toBe(word);
      expect(word).toMatch(/^\p{Lu}/u);
    }
    for (const { emoji } of ANIMALS) {
      expect(emoji.normalize('NFC')).toBe(emoji);
      expect(emoji.includes('\u200d') || emoji.includes('\ufe0f')).toBe(false);
    }
  });

  it('fits every generated name, numbered ones included, in the byte limit', () => {
    for (const trait of TRAITS) {
      for (const animal of ANIMALS) {
        expect(validate({ emoji: animal.emoji, name: `${trait} ${animal.name} 99` })).toBeNull();
      }
    }
  });
});

describe('nicknameKey', () => {
  it('ignores the avatar, case, outer spaces and normal form', () => {
    expect(nicknameKey('🦊 Playful Fox')).toBe('playful fox');
    expect(nicknameKey('  PLAYFUL fox ')).toBe('playful fox');
    expect(nicknameKey('Cafe\u0301 Owl')).toBe(nicknameKey('Caf\u00e9 Owl'));
  });

  it('is its own key', () => {
    const key = nicknameKey('🦊 Playful Fox');
    expect(nicknameKey(key)).toBe(key);
  });
});

describe('split', () => {
  it('splits the avatar from the name', () => {
    expect(split('🦊 Playful Fox')).toEqual({ emoji: '🦊', name: 'Playful Fox' });
  });

  it('allows the emoji or the name alone', () => {
    expect(split('🦊')).toEqual({ emoji: '🦊', name: '' });
    expect(split('Playful Fox')).toEqual({ name: 'Playful Fox' });
  });

  it('drops quotes around the name and keeps a quoted first word as the name', () => {
    expect(split('🐱 "Night Owl"')).toEqual({ emoji: '🐱', name: 'Night Owl' });
    expect(split('"Night Owl"')).toEqual({ name: 'Night Owl' });
  });
});

describe('validate', () => {
  it('accepts a name at the byte limit and refuses one byte more', () => {
    expect(validate({ name: 'a'.repeat(MAX_NAME_BYTES) })).toBeNull();
    expect(validate({ name: 'a'.repeat(MAX_NAME_BYTES + 1) })).toBe('name_too_long');
    // "é" is two bytes in UTF-8.
    expect(validate({ name: 'é'.repeat(MAX_NAME_BYTES / 2) })).toBeNull();
    expect(validate({ name: `${'é'.repeat(MAX_NAME_BYTES / 2)}a` })).toBe('name_too_long');
  });

  it('refuses an empty name, a name with no letter or digit, and a long emoji', () => {
    expect(validate({ name: '  ' })).toBe('empty');
    expect(validate({ name: '!!! ???' })).toBe('no_letters');
    expect(validate({ emoji: '🦊'.repeat(MAX_EMOJI_BYTES / 4), name: 'Fox' })).toBeNull();
    expect(validate({ emoji: '🦊'.repeat(MAX_EMOJI_BYTES / 4 + 1), name: 'Fox' })).toBe('emoji_too_long');
  });

  it('counts UTF-8 bytes per code point', () => {
    expect(utf8Length('a')).toBe(1);
    expect(utf8Length('é')).toBe(2);
    expect(utf8Length('€')).toBe(3);
    expect(utf8Length('🦊')).toBe(4);
    expect(utf8Length('\ud83e')).toBe(3);
  });
});

describe('generate and display', () => {
  it('builds "<trait> <animal>" with the animal emoji', () => {
    expect(generate(() => 0)).toEqual({ emoji: ANIMALS[0].emoji, name: `${TRAITS[0]} ${ANIMALS[0].name}` });
    const last = generate(() => 0.999999);
    expect(last.name).toBe(`${TRAITS.at(-1)} ${ANIMALS.at(-1)?.name}`);
  });

  it('shows the avatar before the name, or the name alone', () => {
    expect(display({ emoji: '🦊', name: 'Fox' })).toBe('🦊 Fox');
    expect(display({ emoji: '', name: 'Fox' })).toBe('Fox');
  });
});

describe('assign', () => {
  it('tries 20 random names, then 50 numbered ones, then gives up', async () => {
    /** @type {string[]} */
    const tried = [];
    const result = await assign((candidate) => {
      tried.push(candidate.name);
      return { status: 'taken' };
    }, () => 0);
    expect(result).toBeNull();
    expect(tried).toHaveLength(70);
    expect(tried.slice(0, 20).every((n) => !/\d$/.test(n))).toBe(true);
    expect(tried.slice(20).every((n) => / \d\d$/.test(n))).toBe(true);
  });

  it('stops at the first accepted or stopping candidate and passes its value back', async () => {
    let n = 0;
    const ok = await assign(() => (++n === 3 ? { status: 'ok', value: 'v' } : { status: 'taken' }), sequence([0.1]));
    expect(ok).toMatchObject({ status: 'ok', value: 'v' });
    expect(n).toBe(3);
    const stopped = await assign(() => ({ status: 'stop' }), () => 0);
    expect(stopped?.status).toBe('stop');
  });

  it('throws on an unknown status', async () => {
    await expect(assign(() => /** @type {never} */ ({ status: 'maybe' }), () => 0)).rejects.toThrow();
  });
});
