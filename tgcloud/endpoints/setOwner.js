// Stores the owner's Telegram user id, then registers the command menu so
// the owner's commands show in the owner's chat. CLI only:
//   npx tgcloud run endpoints/setOwner '{ id: 123456789 }'
// `tgcloud run` passes no init data; Mini App calls always carry verified
// init data, so they are refused.

import { api, db, EndpointError } from 'sdk';
import { registerMenu } from '../lib/menu.js';
import { getOwnerId, setSetting } from '../lib/store.js';

/**
 * @param {{ id?: unknown }} input
 * @param {{ initData?: object }} ctx
 * @returns {Promise<{ ok: true, menu: import('../lib/menu.js').MenuResult }>}
 */
export default async function (input, ctx) {
  if (ctx?.initData) throw new EndpointError('Not available', { code: 'CLI_ONLY' });
  const id = input?.id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new EndpointError('id must be a positive integer user id', { code: 'BAD_ID' });
  }
  const previous = await getOwnerId(db);
  await setSetting(db, 'owner_id', String(id));
  if (previous !== 0 && previous !== id) {
    try {
      // The previous owner's chat falls back to the member menu.
      await api.deleteMyCommands({ scope: { type: 'chat', chat_id: previous } });
    } catch {
      // Best-effort: the owner commands stay silent for them anyway.
    }
  }
  return { ok: true, menu: await registerMenu({ api, db }) };
}
