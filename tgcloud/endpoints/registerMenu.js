// Registers the bot's command menu. `npm run deploy` runs it after each push:
//   npx tgcloud run endpoints/registerMenu '{}'
// `tgcloud run` passes no init data; Mini App calls always carry verified
// init data, so they are refused.

import { api, db, EndpointError } from 'sdk';
import { registerMenu } from '../lib/menu.js';

/**
 * @param {unknown} _input
 * @param {{ initData?: object }} ctx
 * @returns {Promise<{ ok: true, menu: import('../lib/menu.js').MenuResult }>}
 */
export default async function (_input, ctx) {
  if (ctx?.initData) throw new EndpointError('Not available', { code: 'CLI_ONLY' });
  return { ok: true, menu: await registerMenu({ api, db }) };
}
