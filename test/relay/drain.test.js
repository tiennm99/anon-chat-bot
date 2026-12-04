import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEND_BUDGET, SEND_GAP_MS } from '../../tgcloud/lib/config.js';
import { drain, drainAndPrune, newBudget } from '../../tgcloud/lib/relay.js';
import { getMember, getSetting, insertPost, fanOut } from '../../tgcloud/lib/store.js';
import { createApi } from '../fakes/sdk.js';
import { openDb } from '../fakes/sqlite.js';
import { addMember, addPost, deliveryRows, T0 } from '../helpers.js';

/** @type {import('../fakes/sqlite.js').TestDb} */
let db;
/** @type {ReturnType<typeof createApi>} */
let fake;
let nowMs = T0 * 1000;
const clock = () => nowMs;

beforeEach(() => {
  db = openDb();
  fake = createApi();
  nowMs = T0 * 1000;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * @param {Partial<import('../../tgcloud/lib/relay.js').RelayDeps>} [over]
 * @returns {import('../../tgcloud/lib/relay.js').RelayDeps}
 */
function deps(over = {}) {
  return { db, api: fake.api, clock, budget: newBudget(clock), sleep: null, ...over };
}

/**
 * Adds members 1..n, all active.
 * @param {number} n
 * @returns {Promise<void>}
 */
async function members(n) {
  for (let id = 1; id <= n; id += 1) await addMember(db, id);
}

/** @returns {unknown[]} recipients of recorded calls, in order */
function sentTo() {
  return fake.calls.map((c) => c.params.chat_id);
}

describe('sending', () => {
  it('sends every queued copy and marks it sent', async () => {
    await members(3);
    await addPost(db, 1, 1);
    const summary = await drain(deps());
    expect(summary).toEqual({ sent: 2, skipped: 0, failed: 0, retried: 0, released: 0 });
    expect(sentTo()).toEqual([2, 3]);
    expect((await deliveryRows(db)).every((r) => r.state === 'sent')).toBe(true);
  });

  it('delivers a recipient\'s copies in order across invocations', async () => {
    await members(2);
    await addPost(db, 1, 1, { text: 'first' });
    await addPost(db, 1, 2, { text: 'second' });
    await drain(deps());
    expect(fake.calls.map((c) => String(c.params.text).split('\n')[1])).toEqual(['first', 'second']);
  });
});

describe('throttling', () => {
  it('stops on 429, releases the rest unchanged and resumes after throttle_until', async () => {
    await members(4);
    await addPost(db, 1, 1);
    fake.fail('sendMessage', 429, 'Too Many Requests', { retry_after: 5 }, 1);
    const summary = await drain(deps());
    expect(fake.calls).toHaveLength(1);
    expect(summary.released).toBe(3);
    expect(await getSetting(db, 'throttle_until')).toBe(String(T0 + 5));
    const rows = await deliveryRows(db);
    expect(rows.every((r) => r.state === 'pending' && r.attempts === 0 && r.claimed_at === null)).toBe(true);

    nowMs += 4000;
    expect(await drain(deps())).toMatchObject({ sent: 0, released: 0 });
    expect(fake.calls).toHaveLength(1);

    nowMs += 1000;
    expect((await drain(deps())).sent).toBe(3);
  });
});

describe('budget', () => {
  it('releases claimed rows it had no time left to send', async () => {
    await members(4);
    await addPost(db, 1, 1);
    const budget = newBudget(clock);
    // Every send takes the rest of the time budget.
    fake.on('sendMessage', () => {
      nowMs = budget.deadline;
      return { message_id: 1 };
    });
    const summary = await drain(deps({ budget }));
    expect(summary).toMatchObject({ sent: 1, released: 2 });
    const rows = await deliveryRows(db);
    expect(rows.map((r) => r.state)).toEqual(['sent', 'pending', 'pending']);
    expect(rows.every((r) => r.attempts === 0)).toBe(true);
  });

  it('spends no more than what the handler left', async () => {
    await members(6);
    await addPost(db, 1, 1);
    const budget = newBudget(clock);
    budget.calls = 2;
    const summary = await drain(deps({ budget }));
    expect(fake.calls).toHaveLength(2);
    expect(summary.sent).toBe(2);
    expect(budget.calls).toBe(0);
    expect((await deliveryRows(db)).filter((r) => r.state === 'pending')).toHaveLength(3);
  });

  it('does not start a two-part copy it cannot finish', async () => {
    await members(2);
    await addPost(db, 1, 1, { text: 'x'.repeat(5000) });
    const budget = newBudget(clock);
    budget.calls = 1;
    const summary = await drain(deps({ budget }));
    expect(fake.calls).toHaveLength(0);
    expect(summary.released).toBe(1);
  });

  it('caps one invocation at the send budget', async () => {
    await members(SEND_BUDGET + 5);
    await addPost(db, 1, 1);
    const summary = await drain(deps());
    expect(fake.calls).toHaveLength(SEND_BUDGET);
    expect(summary.sent).toBe(SEND_BUDGET);
  });
});

describe('failures', () => {
  it('marks a recipient who blocked the bot and tells the others', async () => {
    await members(3);
    await addPost(db, 1, 1);
    fake.on('sendMessage', (params) => {
      if (params.chat_id === 2) {
        const err = Object.assign(new Error('Forbidden'), { code: 403, description: 'Forbidden: bot was blocked by the user' });
        throw err;
      }
      return { message_id: 1 };
    });
    const summary = await drain(deps());
    // The copy to 3, then the "left" notice to 1 and 3.
    expect(summary).toMatchObject({ sent: 3, skipped: 1 });
    expect((await getMember(db, 2))?.status).toBe('blocked');
    const notices = fake.calls.filter((c) => c.params.parse_mode === 'HTML');
    expect(notices.map((c) => c.params.chat_id).sort()).toEqual([1, 3]);
    expect(String(notices[0].params.text)).toContain('left the group');
  });

  it('treats a 400 "chat not found" as gone', async () => {
    await members(2);
    await addPost(db, 1, 1);
    fake.fail('sendMessage', 400, 'Bad Request: chat not found', undefined, 1);
    await drain(deps());
    expect((await getMember(db, 2))?.status).toBe('blocked');
  });

  it('falls back to send<kind> by file id when the copy is refused', async () => {
    await members(2);
    const { id } = await insertPost(db, {
      kind: 'msg', authorId: 1, srcChatId: 1, srcMessageId: 9, text: 'cap', entities: null,
      fileKind: 'photo', fileId: 'PHOTO', headerName: 'A', headerEmoji: null, noticeHtml: null,
    }, T0);
    await fanOut(db, id, 1);
    fake.fail('copyMessage', 400, 'Bad Request: message to copy not found');
    expect((await drain(deps())).sent).toBe(1);
    expect(fake.calls.map((c) => c.method)).toEqual(['copyMessage', 'sendPhoto']);
    expect(fake.calls[1].params).toMatchObject({ chat_id: 2, photo: 'PHOTO', caption: 'A\ncap' });
  });

  it('does not blame the recipient for a copy refused as gone when the fallback works', async () => {
    await members(4);
    const { id } = await insertPost(db, {
      kind: 'msg', authorId: 1, srcChatId: 1, srcMessageId: 9, text: 'cap', entities: null,
      fileKind: 'photo', fileId: 'PHOTO', headerName: 'A', headerEmoji: null, noticeHtml: null,
    }, T0);
    await fanOut(db, id, 1);
    fake.fail('copyMessage', 400, 'Bad Request: chat not found', undefined, 1);
    fake.fail('copyMessage', 403, 'Forbidden: user is deactivated', undefined, 1);
    const summary = await drain(deps());
    expect(summary).toMatchObject({ sent: 3, skipped: 0 });
    expect(fake.calls.map((c) => c.method)).toEqual(['copyMessage', 'sendPhoto', 'copyMessage', 'sendPhoto', 'copyMessage']);
    for (const user of [2, 3, 4]) expect((await getMember(db, user))?.status).toBe('active');
    expect((await deliveryRows(db)).map((r) => r.state)).toEqual(['sent', 'sent', 'sent']);
  });

  it('marks the recipient gone when the fallback of a media copy is refused as gone too', async () => {
    await members(2);
    const { id } = await insertPost(db, {
      kind: 'msg', authorId: 1, srcChatId: 1, srcMessageId: 9, text: 'cap', entities: null,
      fileKind: 'photo', fileId: 'PHOTO', headerName: 'A', headerEmoji: null, noticeHtml: null,
    }, T0);
    await fanOut(db, id, 1);
    fake.fail('copyMessage', 403, 'Forbidden: bot was blocked by the user', undefined, 1);
    fake.fail('sendPhoto', 403, 'Forbidden: bot was blocked by the user', undefined, 1);
    expect(await drain(deps())).toMatchObject({ skipped: 1 });
    expect(fake.calls.slice(0, 2).map((c) => c.method)).toEqual(['copyMessage', 'sendPhoto']);
    expect((await getMember(db, 2))?.status).toBe('blocked');
  });

  it('fails a copy whose fallback is refused too, and retries other errors with backoff', async () => {
    await members(3);
    const { id } = await insertPost(db, {
      kind: 'msg', authorId: 1, srcChatId: 1, srcMessageId: 9, text: null, entities: null,
      fileKind: 'sticker', fileId: 'ST', headerName: 'A', headerEmoji: null, noticeHtml: null,
    }, T0);
    await fanOut(db, id, 1);
    fake.fail('copyMessage', 400, 'Bad Request: wrong file');
    fake.fail('sendSticker', 400, 'Bad Request: wrong file', undefined, 1);
    fake.fail('sendSticker', 500, 'Internal Server Error', undefined, 1);
    const summary = await drain(deps());
    expect(summary).toMatchObject({ failed: 1, retried: 1 });
    const rows = await deliveryRows(db);
    expect(rows.map((r) => r.state)).toEqual(['failed', 'pending']);
    expect(rows[1]).toMatchObject({ attempts: 1, not_before: T0 + 2 });
    expect(JSON.parse(String(await getSetting(db, 'last_error')))).toMatchObject({ category: 'api_500', place: 'relay' });
  });

  it('gives up a copy at the attempt limit', async () => {
    await members(2);
    await addPost(db, 1, 1);
    await db.run('UPDATE deliveries SET attempts = 5', {});
    expect((await drain(deps())).failed).toBe(1);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('who receives', () => {
  it('skips copies from a banned author and to members who left', async () => {
    await members(3);
    await addPost(db, 1, 1);
    await addPost(db, 2, 1);
    await db.run("UPDATE members SET status = 'banned' WHERE user_id = 1", {});
    await db.run("UPDATE members SET status = 'stopped' WHERE user_id = 3", {});
    const summary = await drain(deps());
    // Post of 1 to 2 and 3: banned author; post of 2 to 1: banned recipient; to 3: stopped.
    expect(summary).toMatchObject({ sent: 0, skipped: 4 });
    expect(fake.calls).toHaveLength(0);
  });

  it('still delivers a message whose author stopped after sending it', async () => {
    await members(2);
    await addPost(db, 1, 1);
    await db.run("UPDATE members SET status = 'stopped' WHERE user_id = 1", {});
    expect((await drain(deps())).sent).toBe(1);
  });
});

describe('send gap', () => {
  it('sleeps between sends, not before the first', async () => {
    await members(4);
    await addPost(db, 1, 1);
    const sleep = vi.fn(async () => {});
    await drain(deps({ sleep }));
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(SEND_GAP_MS);
  });

  it('does not sleep where setTimeout does not exist', async () => {
    await members(3);
    await addPost(db, 1, 1);
    const sleep = vi.fn(async () => {});
    vi.stubGlobal('setTimeout', undefined);
    await drain(deps({ sleep }));
    vi.unstubAllGlobals();
    expect(sleep).not.toHaveBeenCalled();
    expect(fake.calls).toHaveLength(2);
  });
});

describe('drainAndPrune', () => {
  it('prunes after draining', async () => {
    await members(2);
    await addPost(db, 1, 1);
    await db.run("UPDATE deliveries SET state = 'sent', done_at = :t", { ':t': T0 - 86401 });
    await drainAndPrune(deps());
    expect(await deliveryRows(db)).toHaveLength(0);
  });
});
