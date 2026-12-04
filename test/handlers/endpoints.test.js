import { describe, expect, it } from 'vitest';
import drainEndpoint from '../../tgcloud/endpoints/drain.js';
import registerMenuEndpoint from '../../tgcloud/endpoints/registerMenu.js';
import setOwnerEndpoint from '../../tgcloud/endpoints/setOwner.js';
import { menuCommands } from '../../tgcloud/lib/commands.js';
import { getOwnerId } from '../../tgcloud/lib/store.js';
import { EndpointError, fake } from '../fakes/sdk.js';
import { addMember, addPost } from '../helpers.js';
import { calls, db, useHarness } from './harness.js';

useHarness();

const MINI_APP = { initData: { user: { id: 1 } } };

describe('CLI-only endpoints', () => {
  it('refuse a Mini App call', async () => {
    for (const endpoint of [setOwnerEndpoint, registerMenuEndpoint, drainEndpoint]) {
      await expect(endpoint({ id: 5 }, MINI_APP)).rejects.toBeInstanceOf(EndpointError);
      await expect(endpoint({ id: 5 }, MINI_APP)).rejects.toMatchObject({ code: 'CLI_ONLY' });
    }
    expect(await getOwnerId(db())).toBe(0);
    expect(calls()).toHaveLength(0);
  });

  it('setOwner stores the id and registers both menus', async () => {
    expect(await setOwnerEndpoint({ id: 5 }, {})).toEqual({ ok: true, menu: { owner: 'set' } });
    expect(await getOwnerId(db())).toBe(5);
    expect(calls().map((c) => c.params)).toEqual([
      { commands: menuCommands(false), scope: { type: 'all_private_chats' } },
      { commands: menuCommands(true), scope: { type: 'chat', chat_id: 5 } },
    ]);
  });

  it('setOwner clears the previous owner\'s menu', async () => {
    await setOwnerEndpoint({ id: 5 }, {});
    fake.fail('deleteMyCommands', 400, 'Bad Request: chat not found');
    await setOwnerEndpoint({ id: 6 }, {});
    expect(calls().find((c) => c.method === 'deleteMyCommands')?.params).toEqual({
      scope: { type: 'chat', chat_id: 5 },
    });
    expect(await getOwnerId(db())).toBe(6);
  });

  it('setOwner refuses an id that is not a positive integer', async () => {
    for (const id of [undefined, 0, -3, 1.5, '5', Number.MAX_SAFE_INTEGER + 2]) {
      await expect(setOwnerEndpoint({ id }, {})).rejects.toMatchObject({ code: 'BAD_ID' });
    }
  });

  it('registerMenu reports an unset owner and a failed owner menu', async () => {
    expect(await registerMenuEndpoint({}, {})).toEqual({ ok: true, menu: { owner: 'unset' } });
    await setOwnerEndpoint({ id: 5 }, {});
    fake.on('setMyCommands', (params) => {
      if (/** @type {{ type: string }} */ (params.scope).type === 'chat') {
        throw Object.assign(new Error('x'), { code: 400 });
      }
      return true;
    });
    expect(await registerMenuEndpoint({}, {})).toEqual({ ok: true, menu: { owner: 'failed', error: 'api_400' } });
  });

  it('drain sends what is queued', async () => {
    await addMember(db(), 1);
    await addMember(db(), 2);
    await addPost(db(), 1, 1);
    expect(await drainEndpoint({}, {})).toMatchObject({ sent: 1 });
    expect(calls().map((c) => c.params.chat_id)).toEqual([2]);
  });
});
