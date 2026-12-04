import { describe, expect, it } from 'vitest';
import { MSG_NOT_JOINED, MSG_REMOVED } from '../../tgcloud/lib/members.js';
import { MSG_UNSUPPORTED } from '../../tgcloud/lib/relay.js';
import { fake } from '../fakes/sdk.js';
import { addMember } from '../helpers.js';
import { calls, db, deliver, message, reactionsIn, say, textsTo, useHarness } from './harness.js';

useHarness();

/**
 * Adds two active members: 1 (Calm Fox, the sender) and 2.
 * @returns {Promise<void>}
 */
async function pair() {
  await addMember(db(), 1, { nickname: 'Calm Fox' });
  await addMember(db(), 2, { nickname: 'Bold Cat' });
}

/**
 * Calls made to member 2's chat, as method names.
 * @returns {string[]}
 */
function methodsTo2() {
  return calls().filter((c) => c.params.chat_id === 2).map((c) => c.method);
}

describe('text', () => {
  it('relays text with its entities under the nickname and reacts 👌', async () => {
    await pair();
    await say(1, 'hi there', { entities: [{ type: 'bold', offset: 3, length: 5 }] });
    const [copy] = calls().filter((c) => c.params.chat_id === 2);
    expect(copy.params).toEqual({
      chat_id: 2,
      text: '🦊 Calm Fox\nhi there',
      entities: [{ type: 'bold', offset: 3, length: 8 }, { type: 'bold', offset: 15, length: 5 }],
    });
    expect(reactionsIn(1)).toEqual(['👌']);
    expect(textsTo(1)).toEqual([]);
    expect(await db().get("SELECT count FROM usage WHERE kind = 'chat'", {})).toEqual({ count: 1 });
  });

  it('splits a long text, opening the second message with the author\'s name', async () => {
    await pair();
    const long = 'y'.repeat(4500);
    await say(1, long);
    const first = 4096 - '🦊 Calm Fox\n'.length;
    expect(textsTo(2)).toEqual([`🦊 Calm Fox\n${long.slice(0, first)}`, `↳ 🦊 Calm Fox\n${long.slice(first)}`]);
  });

  it('stores a redelivered message once', async () => {
    await pair();
    const msg = message(1, { text: 'once' });
    await deliver(msg, 40);
    await deliver(msg, 41);
    expect(await db().all('SELECT id FROM posts', {})).toHaveLength(1);
    expect(await db().all('SELECT id FROM deliveries', {})).toHaveLength(1);
    expect(textsTo(2)).toHaveLength(1);
    expect(await db().get("SELECT count FROM usage WHERE kind = 'chat'", {})).toEqual({ count: 1 });
    // The reaction is set again; it is idempotent on Telegram's side.
    expect(reactionsIn(1)).toEqual(['👌', '👌']);
  });
});

describe('files', () => {
  it('copies a photo with the nickname in a short caption', async () => {
    await pair();
    await say(1, undefined, { photo: [{ file_id: 'small' }, { file_id: 'large' }], caption: 'look' });
    expect(methodsTo2()).toEqual(['copyMessage']);
    const [copy] = calls().filter((c) => c.params.chat_id === 2);
    expect(copy.params).toMatchObject({ from_chat_id: 1, caption: '🦊 Calm Fox\nlook' });
  });

  it('moves a long caption to its own message', async () => {
    await pair();
    const caption = 'c'.repeat(1100);
    await say(1, undefined, { photo: [{ file_id: 'p' }], caption });
    expect(methodsTo2()).toEqual(['copyMessage', 'sendMessage']);
    expect(textsTo(2)).toEqual([`↳ 🦊 Calm Fox\n${caption}`]);
  });

  it('sends the header before a sticker, and a video note the same way', async () => {
    await pair();
    await say(1, undefined, { sticker: { file_id: 'st' } });
    await say(1, undefined, { video_note: { file_id: 'vn' } });
    expect(methodsTo2()).toEqual(['sendMessage', 'copyMessage', 'sendMessage', 'copyMessage']);
  });

  it('falls back to send<kind> when the copy is refused', async () => {
    await pair();
    fake.fail('copyMessage', 400, 'Bad Request: message can\'t be copied');
    await say(1, undefined, { sticker: { file_id: 'st' } });
    expect(methodsTo2()).toEqual(['sendMessage', 'copyMessage', 'sendSticker']);
    expect(calls().find((c) => c.method === 'sendSticker')?.params).toEqual({ chat_id: 2, sticker: 'st' });
  });
});

describe('refusals', () => {
  it('reacts 💔 to an unsupported kind and says why', async () => {
    await pair();
    await say(1, undefined, { location: { latitude: 1, longitude: 2 } });
    expect(reactionsIn(1)).toEqual(['💔']);
    expect(calls().find((c) => c.method === 'sendMessage')?.params).toEqual({ chat_id: 1, text: MSG_UNSUPPORTED });
    expect(methodsTo2()).toEqual([]);
  });

  it('reacts 💔 to a non-member and a banned user', async () => {
    await addMember(db(), 2);
    await addMember(db(), 3, { status: 'banned' });
    await say(1, 'hello?');
    await say(3, 'still here?');
    expect(reactionsIn(1)).toEqual(['💔']);
    expect(reactionsIn(3)).toEqual(['💔']);
    const plain = calls().filter((c) => c.method === 'sendMessage').map((c) => [c.params.chat_id, c.params.text]);
    expect(plain).toEqual([[1, MSG_NOT_JOINED], [3, MSG_REMOVED]]);
    expect(await db().all('SELECT id FROM posts', {})).toHaveLength(0);
  });

  it('ignores unknown commands and commands for another bot', async () => {
    await pair();
    await say(1, '/foo bar');
    await say(1, '/start@otherbot');
    expect(calls()).toHaveLength(0);
    expect(await db().all('SELECT id FROM posts', {})).toHaveLength(0);
  });
});
