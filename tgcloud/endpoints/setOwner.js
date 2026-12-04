// Stores the owner's Telegram user id. CLI only:
//   npx tgcloud run endpoints/setOwner '{ id: 123456789 }'
// `tgcloud run` passes no init data; Mini App calls always carry verified
// init data, so they are refused.

import { db, EndpointError } from 'sdk';
import { setSetting } from '../lib/store.js';

/**
 * @param {{ id?: unknown }} input
 * @param {{ initData?: object }} ctx
 * @returns {Promise<{ ok: true }>}
 */
export default async function (input, ctx) {
  if (ctx?.initData) throw new EndpointError('Not available', { code: 'CLI_ONLY' });
  const id = input?.id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new EndpointError('id must be a positive integer user id', { code: 'BAD_ID' });
  }
  await setSetting(db, 'owner_id', String(id));
  return { ok: true };
}
