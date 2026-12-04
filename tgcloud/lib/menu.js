// Registers the bot's "/" command menu: the member commands in every
// private chat, and every command in the owner's chat once an owner is set.
// Both calls are idempotent. No SDK import: the Bot API and database are
// injected.

import { menuCommands } from './commands.js';
import { errorCategory, getOwnerId } from './store.js';

/**
 * What registering the menu did with the owner's menu.
 * @typedef {object} MenuResult
 * @property {'set' | 'unset' | 'failed'} owner `unset` when no owner is stored yet
 * @property {string} [error] the failure category when `owner` is `failed`
 */

/**
 * Sets the member menu for all private chats, then, when an owner is
 * stored, the full menu for the owner's chat. A failure of the owner's menu
 * (for example before the owner ever opened the chat) is reported, not
 * thrown, so the member menu and the caller's own work still count.
 * @param {{ api: import('./relay.js').Api, db: import('./store.js').Db }} deps
 * @returns {Promise<MenuResult>}
 */
export async function registerMenu({ api, db }) {
  await api.setMyCommands({ commands: menuCommands(false), scope: { type: 'all_private_chats' } });
  const ownerId = await getOwnerId(db);
  if (ownerId === 0) return { owner: 'unset' };
  try {
    await api.setMyCommands({ commands: menuCommands(true), scope: { type: 'chat', chat_id: ownerId } });
    return { owner: 'set' };
  } catch (err) {
    return { owner: 'failed', error: errorCategory(err) };
  }
}
