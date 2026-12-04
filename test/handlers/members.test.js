import { describe, expect, it } from 'vitest';
import handleChatMember from '../../tgcloud/handlers/my_chat_member.js';
import { SEND_BUDGET } from '../../tgcloud/lib/config.js';
import { MSG_LEFT, MSG_NOT_JOINED, MSG_REMOVED, MSG_WELCOME_BACK } from '../../tgcloud/lib/members.js';
import { getMember } from '../../tgcloud/lib/store.js';
import { addMember, addPost } from '../helpers.js';
import {
  calls,
  clearCalls,
  db,
  deliver,
  message,
  OWNER,
  say,
  setOwner,
  settleQueue,
  textsTo,
  useHarness,
} from './harness.js';

useHarness();

describe('/start', () => {
  it('joins, replies with the intro, sends the backlog, then tells the others', async () => {
    await addMember(db(), 1);
    await addMember(db(), 2);
    await addPost(db(), 1, 1, { text: 'hello all' });
    await settleQueue();

    await say(3, '/start');
    const joined = await getMember(db(), 3);
    expect(joined).toMatchObject({ status: 'active', tgName: 'User 3' });

    const all = calls();
    expect(all.length).toBeLessThanOrEqual(SEND_BUDGET);
    const intro = all.findIndex((c) => String(c.params.text).includes('Welcome to the anonymous group'));
    const backlog = all.findIndex((c) => c.params.chat_id === 3 && String(c.params.text).includes('hello all'));
    const notices = all.flatMap((c, i) => (String(c.params.text).includes('joined the group') ? [i] : []));
    expect(intro).toBe(0);
    expect(backlog).toBe(1);
    expect(notices.map((i) => all[i].params.chat_id).sort()).toEqual([1, 2]);
    expect(Math.min(...notices)).toBeGreaterThan(backlog);
    expect(String(all[notices[0]].params.text)).toContain(joined?.nickname);
  });

  it('lists the commands to an active member and joins nobody twice', async () => {
    await say(1, '/start');
    clearCalls();
    await say(1, '/start');
    expect(textsTo(1)).toHaveLength(1);
    expect(textsTo(1)[0]).toContain('/messages');
    expect(await db().all('SELECT * FROM members', {})).toHaveLength(1);
  });

  it('tells a banned user they were removed', async () => {
    await addMember(db(), 1, { status: 'banned' });
    await say(1, '/start');
    expect(textsTo(1)).toEqual([MSG_REMOVED]);
  });
});

describe('/stop', () => {
  it('leaves, replies, and tells the others', async () => {
    await addMember(db(), 1);
    await addMember(db(), 2);
    await say(1, '/stop');
    expect((await getMember(db(), 1))?.status).toBe('stopped');
    expect(textsTo(1)).toEqual([MSG_LEFT]);
    expect(textsTo(2)).toHaveLength(1);
    expect(textsTo(2)[0]).toContain('left the group');
  });

  it('runs a redelivered update once', async () => {
    await addMember(db(), 1);
    await addMember(db(), 2);
    const msg = message(1, { text: '/stop' });
    await deliver(msg, 77);
    await deliver(msg, 77);
    expect(textsTo(1)).toEqual([MSG_LEFT]);
    expect(textsTo(2)).toHaveLength(1);
    expect(await db().get("SELECT count FROM usage WHERE kind = 'command'", {})).toEqual({ count: 1 });
  });
});

describe('/ban and /unban', () => {
  it('bans the holder of a nickname, tells them, and replies to the owner', async () => {
    await setOwner();
    await addMember(db(), OWNER, { nickname: 'Owner Nine' });
    await addMember(db(), 1, { nickname: 'Calm Fox' });
    await addMember(db(), 2, { nickname: 'Bold Cat' });
    await say(OWNER, '/ban calm fox');
    expect((await getMember(db(), 1))?.status).toBe('banned');
    expect(textsTo(1)).toEqual([MSG_REMOVED]);
    expect(textsTo(OWNER)[0]).toContain('Removed 🦊 <b>Calm Fox</b>');
    expect(textsTo(2).some((t) => t.includes('Calm Fox</b> left the group'))).toBe(true);

    clearCalls();
    await say(OWNER, '/ban Calm Fox');
    expect(textsTo(OWNER)).toEqual(['🦊 <b>Calm Fox</b> is already removed.']);
  });

  it('unbans to stopped, and /start then brings the member back', async () => {
    await setOwner();
    await addMember(db(), OWNER, { nickname: 'Owner Nine' });
    await addMember(db(), 1, { nickname: 'Calm Fox', status: 'banned' });
    await say(OWNER, '/unban Calm Fox');
    expect((await getMember(db(), 1))?.status).toBe('stopped');
    expect(textsTo(1)).toEqual(['You can rejoin the group with /start.']);
    expect(textsTo(OWNER)[0]).toContain('Let 🦊 <b>Calm Fox</b> back in.');

    clearCalls();
    await say(1, '/start');
    expect((await getMember(db(), 1))?.status).toBe('active');
    expect(textsTo(1)[0].startsWith(MSG_WELCOME_BACK)).toBe(true);
    expect(textsTo(OWNER).some((t) => t.includes('returned to the group'))).toBe(true);
  });

  it('answers a name nobody holds', async () => {
    await setOwner();
    await say(OWNER, '/ban Ghost');
    expect(textsTo(OWNER)[0]).toContain('No member is called <b>Ghost</b> now.');
  });
});

describe('blocking the bot', () => {
  it('marks an active member blocked once and tells the others', async () => {
    await addMember(db(), 1);
    await addMember(db(), 2);
    const change = { chat: { id: 1, type: 'private' }, new_chat_member: { status: 'kicked' } };
    await handleChatMember(change, { update: { update_id: 5 } });
    await handleChatMember(change, { update: { update_id: 5 } });
    expect((await getMember(db(), 1))?.status).toBe('blocked');
    expect(textsTo(2)).toHaveLength(1);
    expect(textsTo(2)[0]).toContain('left the group');
  });

  it('ignores an unblock and a group chat', async () => {
    await addMember(db(), 1, { status: 'blocked' });
    await handleChatMember({ chat: { id: 1, type: 'private' }, new_chat_member: { status: 'member' } }, {});
    await handleChatMember({ chat: { id: -5, type: 'group' }, new_chat_member: { status: 'kicked' } }, {});
    expect((await getMember(db(), 1))?.status).toBe('blocked');
    expect(calls()).toHaveLength(0);
  });
});

describe('access', () => {
  it('tells a non-member to join before member-only commands', async () => {
    for (const cmd of ['/messages', '/nickname', '/newnickname']) await say(1, cmd);
    expect(textsTo(1)).toEqual([MSG_NOT_JOINED, MSG_NOT_JOINED, MSG_NOT_JOINED]);
    await say(1, '/stop');
    expect(textsTo(1).at(-1)).toBe(MSG_NOT_JOINED);
  });

  it('ignores owner commands from anyone else, and with no owner set', async () => {
    await addMember(db(), 1, { nickname: 'Calm Fox' });
    await addMember(db(), 2, { nickname: 'Bold Cat' });
    for (const cmd of ['/whois', '/ban Bold Cat', '/unban Bold Cat', '/setnickname X', '/stats']) await say(1, cmd);
    await setOwner();
    for (const cmd of ['/whois', '/ban Bold Cat', '/stats']) await say(1, cmd);
    expect(calls()).toHaveLength(0);
    expect((await getMember(db(), 2))?.status).toBe('active');
  });

  it('ignores chats that are not private, bots and forwarded senders', async () => {
    await deliver({ ...message(1, { text: '/start' }), chat: { id: -100, type: 'supergroup' } });
    await deliver({ ...message(1, { text: '/start' }), from: { id: 1, is_bot: true, first_name: 'B' } });
    await deliver({ ...message(1, { text: '/start' }), chat: { id: 2, type: 'private' } });
    expect(calls()).toHaveLength(0);
    expect(await db().all('SELECT * FROM members', {})).toHaveLength(0);
  });

  it('keeps the stored Telegram name current', async () => {
    await addMember(db(), 1, { tgName: 'Old' });
    await deliver(message(1, { text: '/nickname', from: { id: 1, first_name: 'New', username: 'nu' } }));
    expect((await getMember(db(), 1))?.tgName).toBe('New @nu');
  });
});
