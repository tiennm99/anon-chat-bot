// Sends queued deliveries now, for when no update arrives to drain them.
// CLI only:
//   npx tgcloud run endpoints/drain '{}'
// `tgcloud run` passes no init data; Mini App calls always carry verified
// init data, so they are refused.

import { api, db, EndpointError } from 'sdk';
import { drainAndPrune, newBudget } from '../lib/relay.js';

/**
 * @param {unknown} _input
 * @param {{ initData?: object }} ctx
 * @returns {Promise<import('../lib/relay.js').DrainSummary>}
 */
export default async function (_input, ctx) {
  if (ctx?.initData) throw new EndpointError('Not available', { code: 'CLI_ONLY' });
  const clock = () => Date.now();
  return drainAndPrune({ db, api, clock, budget: newBudget(clock) });
}
