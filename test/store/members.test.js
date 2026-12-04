import { beforeEach, describe, expect, it, vi } from 'vitest';
import { blocked, pastNicknames, renameTo, start } from '../../tgcloud/lib/members.js';
import { nicknameKey } from '../../tgcloud/lib/nickname.js';
import { ANIMALS, TRAITS } from '../../tgcloud/lib/words.js';
import {
  getMember,
  insertMember,
  nicknameHolder,
  reactivateMember,
  renameMember,
  setMemberStatus,
} from '../../tgcloud/lib/store.js';
import { openDb } from '../fakes/sqlite.js';
import { addMember, sequence, T0 } from '../helpers.js';

/** @type {import('../fakes/sqlite.js').TestDb} */
let db;

beforeEach(() => {
  db = openDb();
});

/**
 * @param {number} userId
 * @param {string} nickname
 * @returns {{ userId: number, nickname: string, emoji: string, nicknameKey: string, tgName: null }}
 */
function newMember(userId, nickname) {
  return { userId, nickname, emoji: '🐱', nicknameKey: nicknameKey(nickname), tgName: null };
}

describe('member cap', () => {
  it('refuses a join once the group is full and lets the owner in anyway', async () => {
    const rule = { ownerId: 9, cap: 2 };
    expect(await insertMember(db, newMember(1, 'A One'), T0, rule)).not.toBeNull();
    expect(await insertMember(db, newMember(2, 'B Two'), T0, rule)).not.toBeNull();
    expect(await insertMember(db, newMember(3, 'C Three'), T0, rule)).toBeNull();
    expect(await getMember(db, 3)).toBeNull();
    const owner = await insertMember(db, newMember(9, 'Owner Nine'), T0, rule);
    expect(owner?.status).toBe('active');
  });

  it('does not count the owner against the cap', async () => {
    const rule = { ownerId: 9, cap: 2 };
    await insertMember(db, newMember(9, 'Owner Nine'), T0, rule);
    expect(await insertMember(db, newMember(1, 'A One'), T0, rule)).not.toBeNull();
    expect(await insertMember(db, newMember(2, 'B Two'), T0, rule)).not.toBeNull();
    expect(await insertMember(db, newMember(3, 'C Three'), T0, rule)).toBeNull();
  });

  it('applies the cap to a returning member, never to a banned one', async () => {
    const rule = { ownerId: 0, cap: 1 };
    await addMember(db, 1, { status: 'stopped' });
    await addMember(db, 2, { status: 'banned' });
    await addMember(db, 3);
    expect(await reactivateMember(db, 1, T0, rule)).toBeNull();
    await setMemberStatus(db, 3, ['active'], 'stopped', T0);
    expect((await reactivateMember(db, 1, T0 + 1, rule))?.status).toBe('active');
    expect(await reactivateMember(db, 2, T0, { ownerId: 0, cap: 10 })).toBeNull();
    expect((await getMember(db, 2))?.status).toBe('banned');
  });
});

describe('joining', () => {
  /**
   * @param {() => number} rand
   * @returns {import('../../tgcloud/lib/members.js').MemberDeps & { replies: string[], notices: string[] }}
   */
  function deps(rand) {
    /** @type {string[]} */
    const replies = [];
    /** @type {string[]} */
    const notices = [];
    return {
      db,
      now: T0,
      ownerId: 0,
      rand,
      replies,
      notices,
      reply: async (html) => {
        replies.push(html);
        return true;
      },
      enqueueNotice: async (member, kind) => {
        notices.push(`${member.userId}:${kind}`);
      },
      sendBacklog: async () => {},
    };
  }

  it('creates one row and one notice for two concurrent /start of one user', async () => {
    const a = deps(() => 0);
    const b = deps(() => 0.5);
    await Promise.all([start(a, 1, 'Ann'), start(b, 1, 'Ann')]);
    const rows = await db.all('SELECT * FROM members', {});
    expect(rows).toHaveLength(1);
    expect([...a.notices, ...b.notices]).toEqual(['1:joined']);
  });

  it('moves on to another nickname when the first one is held', async () => {
    await start(deps(() => 0), 1, 'Ann');
    const first = await getMember(db, 1);
    expect(first?.nickname).toBe(`${TRAITS[0]} ${ANIMALS[0].name}`);
    await start(deps(sequence([0, 0, 0.5, 0.5])), 2, 'Bob');
    const second = await getMember(db, 2);
    const mid = (/** @type {readonly unknown[]} */ list) => Math.floor(0.5 * list.length);
    expect(second?.nickname).toBe(`${TRAITS[mid(TRAITS)]} ${ANIMALS[mid(ANIMALS)].name}`);
  });

  it('refuses a second member with the same nickname key', async () => {
    await insertMember(db, newMember(1, 'Calm Fox'), T0, { ownerId: 0, cap: 10 });
    expect(await insertMember(db, newMember(2, 'calm fox'), T0, { ownerId: 0, cap: 10 })).toBeNull();
    expect(await nicknameHolder(db, 'calm fox')).toBe(1);
  });
});

describe('renames', () => {
  it('changes nothing when the row moved since it was read', async () => {
    const read = await addMember(db, 1, { nickname: 'Calm Fox' });
    await renameMember(db, 1, read.rev, { nickname: 'Bold Cat', emoji: '🐱', nicknameKey: 'bold cat' }, '[]', T0);
    expect(await renameMember(db, 1, read.rev, {
      nickname: 'Shy Owl', emoji: '🦉', nicknameKey: 'shy owl',
    }, '[]', T0)).toBeNull();
    const outcome = await renameTo(db, read, { nickname: 'Shy Owl', emoji: '🦉' }, T0);
    expect(outcome.status).toBe('stale');
    expect((await getMember(db, 1))?.nickname).toBe('Bold Cat');
  });

  it('reports a held key as taken without throwing', async () => {
    await addMember(db, 1, { nickname: 'Calm Fox' });
    const read = await addMember(db, 2, { nickname: 'Bold Cat' });
    expect(await renameTo(db, read, { nickname: 'CALM FOX', emoji: '🦊' }, T0)).toEqual({ status: 'taken' });
  });

  it('keeps the newest ten past nicknames', async () => {
    let member = await addMember(db, 1, { nickname: 'Name 0' });
    for (let i = 1; i <= 12; i += 1) {
      const outcome = await renameTo(db, member, { nickname: `Name ${i}`, emoji: '🦊' }, T0 + i);
      if (outcome.status !== 'ok') throw new Error(`rename ${i} failed`);
      member = outcome.member;
    }
    const past = pastNicknames(member);
    expect(past).toHaveLength(10);
    expect(past.map((p) => p.name)).toEqual(Array.from({ length: 10 }, (_, i) => `Name ${i + 2}`));
    expect(past.at(-1)).toMatchObject({ name: 'Name 11', from: T0 + 11, to: T0 + 12 });
  });
});

describe('status changes', () => {
  it('keeps a ban when a send to the member fails with 403 afterwards', async () => {
    await addMember(db, 1);
    const enqueueNotice = vi.fn(async () => {});
    expect(await setMemberStatus(db, 1, ['active'], 'banned', T0)).not.toBeNull();
    expect(await blocked({ db, now: T0 + 1, enqueueNotice }, 1)).toBe(false);
    expect((await getMember(db, 1))?.status).toBe('banned');
    expect(enqueueNotice).not.toHaveBeenCalled();
  });

  it('still bans a member who was marked blocked first', async () => {
    await addMember(db, 1);
    const enqueueNotice = vi.fn(async () => {});
    expect(await blocked({ db, now: T0, enqueueNotice }, 1)).toBe(true);
    expect(enqueueNotice).toHaveBeenCalledTimes(1);
    expect(await setMemberStatus(db, 1, ['active'], 'banned', T0)).toBeNull();
    expect((await setMemberStatus(db, 1, ['stopped', 'blocked'], 'banned', T0))?.status).toBe('banned');
  });

  it('rejects an unknown status', async () => {
    await expect(setMemberStatus(db, 1, ['active'], /** @type {never} */ ('gone'), T0)).rejects.toThrow();
    await expect(setMemberStatus(db, 1, [], 'active', T0)).rejects.toThrow();
  });
});
