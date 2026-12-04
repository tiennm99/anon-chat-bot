import { beforeEach, describe, expect, it } from 'vitest';
import {
  claimDeliveries,
  expireDeliveries,
  fanOut,
  insertPost,
  pruneRelay,
  releaseDeliveries,
  retryDelivery,
} from '../../tgcloud/lib/store.js';
import { openDb } from '../fakes/sqlite.js';
import { addMember, addPost, deliveryRows, T0 } from '../helpers.js';

const LEASE = 60;

/** @type {import('../fakes/sqlite.js').TestDb} */
let db;

beforeEach(() => {
  db = openDb();
});

/**
 * Sets columns of one delivery directly.
 * @param {number} id
 * @param {Record<string, unknown>} fields column → value
 * @returns {Promise<void>}
 */
async function setDelivery(id, fields) {
  const sets = Object.keys(fields).map((k) => `${k} = :${k}`).join(', ');
  const params = Object.fromEntries(Object.entries(fields).map(([k, v]) => [`:${k}`, v]));
  await db.run(`UPDATE deliveries SET ${sets} WHERE id = :id`, { ...params, ':id': id });
}

/**
 * @param {number} recipientId
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
async function rowsOf(recipientId) {
  return (await deliveryRows(db)).filter((r) => r.recipient_id === recipientId);
}

describe('posts and fan-out', () => {
  it('stores a redelivered message once and queues nothing twice', async () => {
    await addMember(db, 1);
    await addMember(db, 2);
    await addMember(db, 3, { status: 'stopped' });
    const post = {
      kind: /** @type {const} */ ('msg'),
      authorId: 1,
      srcChatId: 1,
      srcMessageId: 7,
      text: 'hi',
      entities: null,
      fileKind: null,
      fileId: null,
      headerName: 'Member 1',
      headerEmoji: null,
      noticeHtml: null,
    };
    const first = await insertPost(db, post, T0);
    const again = await insertPost(db, post, T0 + 5);
    expect(first.created).toBe(true);
    expect(again).toEqual({ id: first.id, created: false });
    expect(await fanOut(db, first.id, 1)).toBe(1);
    expect(await fanOut(db, first.id, 1)).toBe(0);
    expect((await deliveryRows(db)).map((r) => r.recipient_id)).toEqual([2]);
  });

  it('stores every notice, since notices have no source ids', async () => {
    const notice = {
      kind: /** @type {const} */ ('notice'),
      authorId: 1,
      srcChatId: null,
      srcMessageId: null,
      text: null,
      entities: null,
      fileKind: null,
      fileId: null,
      headerName: 'A',
      headerEmoji: null,
      noticeHtml: '<i>A joined</i>',
    };
    const a = await insertPost(db, notice, T0);
    const b = await insertPost(db, notice, T0);
    expect(a.id).not.toBe(b.id);
  });
});

describe('claiming', () => {
  beforeEach(async () => {
    for (const id of [1, 2, 3, 4]) await addMember(db, id);
  });

  it('claims only the oldest open delivery of each recipient', async () => {
    await addPost(db, 1, 1);
    await addPost(db, 1, 2);
    const ids = await claimDeliveries(db, T0, LEASE, 100);
    const rows = await deliveryRows(db);
    const claimed = rows.filter((r) => ids.includes(Number(r.id)));
    expect(claimed.map((r) => r.recipient_id).sort()).toEqual([2, 3, 4]);
    expect(claimed.every((r) => r.post_id === rows[0].post_id)).toBe(true);
    expect(claimed.every((r) => r.state === 'sending' && r.claimed_at === T0 && r.attempts === 0)).toBe(true);
  });

  it('gives nothing to a recipient whose head is under a live claim', async () => {
    await addPost(db, 1, 1);
    await addPost(db, 1, 2);
    const first = await claimDeliveries(db, T0, LEASE, 100);
    const second = await claimDeliveries(db, T0 + 1, LEASE, 100);
    expect(first).toHaveLength(3);
    expect(second).toEqual([]);
    for (const recipient of [2, 3, 4]) {
      expect((await rowsOf(recipient)).filter((r) => r.state === 'sending')).toHaveLength(1);
    }
  });

  it('lets a head in backoff block the newer ready row of the same recipient', async () => {
    await addPost(db, 1, 1);
    await addPost(db, 1, 2);
    const [head2] = await rowsOf(2);
    await setDelivery(Number(head2.id), { not_before: T0 + 30 });
    const ids = await claimDeliveries(db, T0, LEASE, 100);
    const rows = await deliveryRows(db);
    const recipients = rows.filter((r) => ids.includes(Number(r.id))).map((r) => r.recipient_id);
    expect(recipients.sort()).toEqual([3, 4]);
    expect((await rowsOf(2)).every((r) => r.state === 'pending')).toBe(true);
  });

  it('respects the limit, oldest ids first', async () => {
    await addPost(db, 1, 1);
    const all = (await deliveryRows(db)).map((r) => Number(r.id));
    expect(await claimDeliveries(db, T0, LEASE, 2)).toEqual(all.slice(0, 2));
    expect(await claimDeliveries(db, T0, LEASE, 0)).toEqual([]);
  });

  it('counts a lease reclaim as an attempt and a normal claim as none', async () => {
    await addPost(db, 1, 1);
    const [first] = await claimDeliveries(db, T0, LEASE, 1);
    const normal = await claimDeliveries(db, T0 + LEASE, LEASE, 100);
    expect(normal).toHaveLength(2);
    expect(normal).not.toContain(first);
    const reclaimed = await claimDeliveries(db, T0 + LEASE + 1, LEASE, 100);
    expect(reclaimed).toContain(first);
    const rows = await deliveryRows(db);
    const byId = new Map(rows.map((r) => [Number(r.id), r]));
    expect(byId.get(first)).toMatchObject({ attempts: 1, claimed_at: T0 + LEASE + 1 });
    expect(reclaimed).toEqual([first]);
    for (const id of normal) expect(byId.get(id)).toMatchObject({ attempts: 0, state: 'sending' });
  });

  it('returns unsent claimed rows to pending without counting an attempt', async () => {
    await addPost(db, 1, 1);
    const ids = await claimDeliveries(db, T0, LEASE, 100);
    expect(await releaseDeliveries(db, ids, T0 - 1)).toBe(0);
    expect(await releaseDeliveries(db, ids, T0)).toBe(3);
    const rows = await deliveryRows(db);
    expect(rows.every((r) => r.state === 'pending' && r.claimed_at === null && r.attempts === 0)).toBe(true);
    expect(await releaseDeliveries(db, [], T0)).toBe(0);
  });

  it('retries a failed send after its backoff', async () => {
    await addPost(db, 1, 1);
    const [id] = await claimDeliveries(db, T0, LEASE, 1);
    expect(await retryDelivery(db, id, T0, 1, T0 + 2)).toBe(true);
    expect(await claimDeliveries(db, T0 + 1, LEASE, 100)).not.toContain(id);
    expect(await claimDeliveries(db, T0 + 2, LEASE, 100)).toContain(id);
  });
});

describe('expiry and pruning', () => {
  beforeEach(async () => {
    for (const id of [1, 2, 3]) await addMember(db, id);
  });

  it('expires old pending rows and old sending rows whose lease ran out', async () => {
    await addPost(db, 1, 1, { now: T0 });
    const [a, b] = (await deliveryRows(db)).map((r) => Number(r.id));
    await setDelivery(b, { state: 'sending', claimed_at: T0 + 3600 });
    const ttl = 3600;
    expect(await expireDeliveries(db, T0 + ttl, LEASE, ttl)).toBe(0);
    expect(await expireDeliveries(db, T0 + ttl + 1, LEASE, ttl)).toBe(1);
    expect(await expireDeliveries(db, T0 + ttl + LEASE + 1, LEASE, ttl)).toBe(1);
    const rows = await deliveryRows(db);
    expect(rows.map((r) => [r.id, r.state])).toEqual([[a, 'expired'], [b, 'expired']]);
  });

  it('keeps posts with open deliveries and the newest messages', async () => {
    const old = await addPost(db, 1, 1, { now: T0 });
    const kept = await addPost(db, 1, 2, { now: T0 });
    const newest = await addPost(db, 1, 3, { now: T0 });
    // The oldest post still owes a copy to member 3; the middle one is finished.
    await db.run("UPDATE deliveries SET state = 'sent', done_at = :t WHERE post_id <> :p OR recipient_id = 2",
      { ':t': T0, ':p': old });
    await pruneRelay(db, T0 + 10, 1);
    const ids = (await db.all('SELECT id FROM posts ORDER BY id', {})).map((r) => Number(r.id));
    expect(ids).toEqual([old, newest]);
    expect(ids).not.toContain(kept);
  });

  it('drops notices nobody is owed once they are old enough', async () => {
    await insertPost(db, {
      kind: 'notice', authorId: 1, srcChatId: null, srcMessageId: null, text: null, entities: null,
      fileKind: null, fileId: null, headerName: 'A', headerEmoji: null, noticeHtml: '<i>x</i>',
    }, T0);
    await pruneRelay(db, T0 + 60, 100);
    expect(await db.all("SELECT id FROM posts WHERE kind = 'notice'", {})).toHaveLength(1);
    await pruneRelay(db, T0 + 301, 100);
    expect(await db.all("SELECT id FROM posts WHERE kind = 'notice'", {})).toHaveLength(0);
  });

  it('drops finished deliveries after a day and keeps open ones', async () => {
    await addPost(db, 1, 1, { now: T0 });
    const [a] = (await deliveryRows(db)).map((r) => Number(r.id));
    await setDelivery(a, { state: 'sent', done_at: T0 });
    await pruneRelay(db, T0 + 86400, 100);
    expect(await deliveryRows(db)).toHaveLength(2);
    await pruneRelay(db, T0 + 86401, 100);
    expect((await deliveryRows(db)).map((r) => r.state)).toEqual(['pending']);
  });
});

describe('query plans', () => {
  /**
   * Runs `fn`, then explains every statement it sent that touches deliveries.
   * @param {() => Promise<unknown>} fn
   * @returns {Promise<string[]>} plan details
   */
  async function plansOf(fn) {
    const from = db.queries.length;
    await fn();
    const sent = db.queries.slice(from).filter((q) => /\bdeliveries\b/.test(q.query));
    expect(sent.length).toBeGreaterThan(0);
    return sent.flatMap((q) => db.raw.prepare(`EXPLAIN QUERY PLAN ${q.query}`).all(q.params)
      .map((r) => String(/** @type {{ detail: unknown }} */ (r).detail)));
  }

  /**
   * Lists plan steps that read deliveries without an index. The claim reads
   * the table under the aliases `h` and the bare name; `d` is the alias used
   * by the prune's subquery.
   * @param {string[]} details
   * @returns {string[]}
   */
  function bareScans(details) {
    return details.filter((d) => /^SCAN (deliveries|h|d)\b/.test(d) && !/USING (COVERING )?INDEX/.test(d));
  }

  beforeEach(async () => {
    for (const id of [1, 2, 3]) await addMember(db, id);
    for (let m = 1; m <= 5; m += 1) await addPost(db, 1, m);
  });

  it('claims through an index', async () => {
    const details = await plansOf(() => claimDeliveries(db, T0, LEASE, 10));
    expect(bareScans(details)).toEqual([]);
  });

  it('expires through an index', async () => {
    const details = await plansOf(() => expireDeliveries(db, T0, LEASE, 3600));
    expect(bareScans(details)).toEqual([]);
  });

  it('prunes finished rows through an index', async () => {
    const details = await plansOf(() => pruneRelay(db, T0, 100));
    expect(bareScans(details)).toEqual([]);
  });
});
