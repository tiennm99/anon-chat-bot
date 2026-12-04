import { describe, expect, it } from 'vitest';
import { MSG_NO_MESSAGES } from '../../tgcloud/lib/backlog.js';
import { BACKLOG_MAX_PAGES, RENAMES_PER_DAY } from '../../tgcloud/lib/config.js';
import { MSG_NOT_JOINED } from '../../tgcloud/lib/members.js';
import { getMember, getSetting } from '../../tgcloud/lib/store.js';
import { fake } from '../fakes/sdk.js';
import { addMember, addPost, T0 } from '../helpers.js';
import { calls, clearCalls, db, OWNER, say, setOwner, settleQueue, textsTo, useHarness } from './harness.js';

useHarness();

describe('/help and /nickname', () => {
  it('lists member commands for a member and every command for the owner', async () => {
    await setOwner();
    await addMember(db(), 1);
    await addMember(db(), OWNER);
    await say(1, '/help');
    await say(OWNER, '/help');
    expect(textsTo(1)[0]).toContain('/stop');
    expect(textsTo(1)[0]).not.toContain('/ban');
    expect(textsTo(OWNER)[0]).toContain('/ban');
  });

  it('tells a non-member how to join above the list', async () => {
    await say(1, '/help');
    expect(textsTo(1)[0].startsWith(`${MSG_NOT_JOINED}\n\n`)).toBe(true);
  });

  it('shows the nickname with the daily limit', async () => {
    await addMember(db(), 1, { nickname: 'Calm Fox' });
    await say(1, '/nickname');
    expect(textsTo(1)).toEqual([
      `You are 🦊 <b>Calm Fox</b>. /newnickname picks a new random one, up to ${RENAMES_PER_DAY} times a day.`,
    ]);
  });
});

describe('/newnickname', () => {
  it('refuses the sixth change of the day for a member', async () => {
    await addMember(db(), 1, { nickname: 'Calm Fox' });
    for (let i = 0; i < RENAMES_PER_DAY; i += 1) await say(1, '/newnickname');
    const member = await getMember(db(), 1);
    expect(JSON.parse(String(member?.history))).toHaveLength(RENAMES_PER_DAY);
    expect(textsTo(1).every((t) => t.startsWith('You are now'))).toBe(true);
    await say(1, '/newnickname');
    expect(textsTo(1).at(-1)).toBe(`You changed your nickname ${RENAMES_PER_DAY} times today. `
      + 'You can change it again at 00:00 16/01.');
    expect((await getMember(db(), 1))?.nickname).toBe(member?.nickname);
  });

  it('does not count the owner\'s /setnickname renames against the member', async () => {
    await setOwner();
    await addMember(db(), OWNER, { nickname: 'Owner Nine' });
    await addMember(db(), 1, { nickname: 'Calm Fox' });
    let current = 'calm fox';
    for (let i = 1; i <= RENAMES_PER_DAY; i += 1) {
      await say(OWNER, `/setnickname ${current} | Set Name ${i}`);
      current = `set name ${i}`;
    }
    const renamed = await getMember(db(), 1);
    expect(renamed?.nickname).toBe(`Set Name ${RENAMES_PER_DAY}`);
    const history = JSON.parse(String(renamed?.history));
    expect(history).toHaveLength(RENAMES_PER_DAY);
    expect(history.every((/** @type {{ by: string }} */ e) => e.by === 'owner')).toBe(true);
    clearCalls();
    await say(1, '/newnickname');
    expect(textsTo(1).at(-1)).toMatch(/^You are now/);
  });

  it('counts history entries with no recorded author as the member\'s own', async () => {
    await addMember(db(), 1, { nickname: 'Calm Fox' });
    const old = Array.from({ length: RENAMES_PER_DAY }, (_, i) => ({ name: `Old ${i}`, emoji: '🦊', from: T0, to: T0 }));
    await db().run('UPDATE members SET history = :h WHERE user_id = 1', { ':h': JSON.stringify(old) });
    await say(1, '/newnickname');
    expect(textsTo(1).at(-1)).toMatch(/^You changed your nickname/);
  });

  it('has no daily limit for the owner', async () => {
    await setOwner();
    await addMember(db(), OWNER, { nickname: 'Owner Nine' });
    for (let i = 0; i <= RENAMES_PER_DAY; i += 1) await say(OWNER, '/newnickname');
    expect(textsTo(OWNER).every((t) => t.startsWith('You are now'))).toBe(true);
  });

  it('takes no name', async () => {
    await addMember(db(), 1);
    await say(1, '/newnickname Shy Owl');
    expect(textsTo(1)[0]).toBe('/newnickname takes no name: it picks a random one.');
  });
});

describe('/setnickname', () => {
  /** @returns {Promise<void>} */
  async function group() {
    await setOwner();
    await addMember(db(), OWNER, { nickname: 'Owner Nine' });
    await addMember(db(), 1, { nickname: 'Calm Fox' });
    await addMember(db(), 2, { nickname: 'Bold Cat', status: 'stopped' });
  }

  it('sets the owner\'s own nickname', async () => {
    await group();
    await say(OWNER, '/setnickname 🐼 Big Panda');
    expect(await getMember(db(), OWNER)).toMatchObject({ emoji: '🐼', nickname: 'Big Panda' });
    expect(textsTo(OWNER)).toEqual(['You are now 🐼 <b>Big Panda</b>. Old messages show the new name.']);
  });

  it('changes only the emoji or only the name', async () => {
    await group();
    await say(OWNER, '/setnickname 🐼');
    expect(await getMember(db(), OWNER)).toMatchObject({ emoji: '🐼', nickname: 'Owner Nine' });
    await say(OWNER, '/setnickname Night Owl');
    expect(await getMember(db(), OWNER)).toMatchObject({ emoji: '🐼', nickname: 'Night Owl' });
  });

  it('sets another member\'s nickname and tells them only when active', async () => {
    await group();
    await say(OWNER, '/setnickname calm fox | 🦉 Wise Owl');
    expect(await getMember(db(), 1)).toMatchObject({ emoji: '🦉', nickname: 'Wise Owl' });
    expect(textsTo(OWNER)[0]).toBe('🦊 <b>Calm Fox</b> is now 🦉 <b>Wise Owl</b>. Old messages show the new name.');
    expect(textsTo(1)).toEqual(['The owner changed your nickname: you are now 🦉 <b>Wise Owl</b>.']);

    await say(OWNER, '/setnickname Bold Cat | Quiet Cat');
    expect((await getMember(db(), 2))?.nickname).toBe('Quiet Cat');
    expect(textsTo(2)).toEqual([]);
  });

  it('says when nothing would change, when a name is taken, and how to use it', async () => {
    await group();
    await say(OWNER, '/setnickname 🦊 Owner Nine');
    expect(textsTo(OWNER).at(-1)).toBe('You are already 🦊 <b>Owner Nine</b>.');
    await say(OWNER, '/setnickname Calm Fox');
    expect(textsTo(OWNER).at(-1)).toBe('<b>Calm Fox</b> is taken.');
    await say(OWNER, '/setnickname');
    expect(textsTo(OWNER).at(-1)).toContain('Usage: /setnickname');
    await say(OWNER, '/setnickname 🦊 !!!');
    expect(textsTo(OWNER).at(-1)).toContain('needs a letter or a digit');
  });
});

describe('/whois', () => {
  it('finds a member by current and by past name, and lists everyone bare', async () => {
    await setOwner();
    await addMember(db(), OWNER, { nickname: 'Owner Nine' });
    await addMember(db(), 1, { nickname: 'Calm Fox', tgName: 'Ann <A>' });
    await say(OWNER, '/setnickname Calm Fox | Wise Owl');
    clearCalls();

    await say(OWNER, '/whois wise owl');
    expect(textsTo(OWNER)[0]).toContain('Who is wise owl');
    expect(textsTo(OWNER)[0]).toContain('Ann &lt;A&gt; · ID <code>1</code> · active');
    expect(textsTo(OWNER)[0]).toContain('→ now');

    await say(OWNER, '/whois Calm Fox');
    expect(textsTo(OWNER)[1]).toContain('held 15/01/2026 10:00 → 15/01/2026 10:00');

    await say(OWNER, '/whois');
    expect(textsTo(OWNER)[2]).toContain('All members (2)');
    expect(textsTo(OWNER)[2]).toContain('↳ 🦊 Calm Fox');

    await say(OWNER, '/whois Nobody');
    expect(textsTo(OWNER)[3]).toBe('No member holds or held <b>Nobody</b>.');
  });
});

describe('/messages', () => {
  it('says when there is nothing yet', async () => {
    await addMember(db(), 1);
    await say(1, '/messages');
    expect(textsTo(1)).toEqual([MSG_NO_MESSAGES]);
  });

  it('pages the backlog, newest last, and marks the reader\'s own messages', async () => {
    await addMember(db(), 1);
    await addMember(db(), 2);
    for (let i = 1; i <= 100; i += 1) await addPost(db(), i % 2 ? 1 : 2, i, { text: `m${i} ${'x'.repeat(290)}` });
    await settleQueue();
    await say(1, '/messages');
    const pages = textsTo(1);
    expect(pages).toHaveLength(BACKLOG_MAX_PAGES);
    expect(pages.at(-1)).toContain('m100 ');
    expect(pages.join('\n')).toMatch(/\(you\) · 10:00\nm99 /);
    expect(pages.every((p) => p.length <= 4096)).toBe(true);
  });

  it('sends nothing more after a 429, the drain included', async () => {
    await addMember(db(), 1);
    await addMember(db(), 2);
    for (let i = 1; i <= 100; i += 1) await addPost(db(), 2, i, { text: 'x'.repeat(300) });
    await settleQueue();
    await addPost(db(), 2, 999, { text: 'queued' });
    let n = 0;
    fake.on('sendMessage', () => {
      n += 1;
      if (n === 2) {
        throw Object.assign(new Error('Too Many Requests'), { code: 429, parameters: { retry_after: 3 } });
      }
      return { message_id: n };
    });
    await say(1, '/messages');
    expect(calls()).toHaveLength(2);
    expect(await getSetting(db(), 'throttle_until')).toBe(String(T0 + 3));
  });
});

describe('/stats', () => {
  it('reports usage, members and queue health for the default period', async () => {
    await setOwner();
    await addMember(db(), OWNER, { tgName: 'Owner' });
    await addMember(db(), 1);
    await addMember(db(), 2, { status: 'banned' });
    await say(1, 'hello');
    await say(1, '/nickname');
    // One copy still owed when the reply is built; the drain runs after it.
    await addPost(db(), OWNER, 50);
    clearCalls();
    await say(OWNER, '/stats');
    const [text] = textsTo(OWNER);
    expect(text).toContain('Last 30 days · today 2026-01-15 (UTC+00:00)');
    expect(text).toMatch(/<b>Chat messages<\/b>\n<pre>#\s+User\s+Messages\n1\s+User 1\s+1<\/pre>/);
    expect(text).toMatch(/1\s+User 1\s+1\s+nickname 1/);
    expect(text).toContain('active 2 · stopped 0 · blocked 0 · banned 1');
    expect(text).toContain('pending 1, oldest 0s · failed 0');
  });

  it('reads 0 as all kept data, clamps large numbers and refuses junk', async () => {
    await setOwner();
    await say(OWNER, '/stats 0');
    await say(OWNER, '/stats 1000');
    await say(OWNER, '/stats 1');
    await say(OWNER, '/stats two');
    const texts = textsTo(OWNER);
    expect(texts[0]).toContain('All kept data (last 90 days)');
    expect(texts[1]).toContain('Last 90 days');
    expect(texts[2]).toContain('Today');
    expect(texts[3]).toBe('Usage: /stats [days] (default 30, 0 = all kept data, at most 90)');
  });
});
