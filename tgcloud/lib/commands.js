// The bot's commands: one table drives command parsing, /help and the
// Telegram command menu. Pure module: no SDK, no database.

/**
 * One command. `member` commands are for everyone; `owner` commands work
 * only for the owner and are silently ignored for anyone else.
 * @typedef {object} Command
 * @property {string} command name without the slash, lower case
 * @property {string} description menu text, 3-256 characters
 * @property {'member' | 'owner'} scope
 * @property {string} [args] argument hint shown by /help
 */

/** @type {ReadonlyArray<Readonly<Command>>} */
export const COMMANDS = Object.freeze([
  { command: 'start', description: 'Join the group', scope: 'member' },
  { command: 'messages', description: 'Show the latest messages', scope: 'member' },
  { command: 'nickname', description: 'Show your nickname', scope: 'member' },
  { command: 'newnickname', description: 'Pick another random nickname', scope: 'member' },
  { command: 'stop', description: 'Leave the group', scope: 'member' },
  { command: 'help', description: 'List the commands', scope: 'member' },
  {
    command: 'whois',
    description: 'Who holds or held a nickname; all members when none is given',
    scope: 'owner',
    args: '[nickname]',
  },
  { command: 'ban', description: 'Remove a member from the group', scope: 'owner', args: '<nickname>' },
  { command: 'unban', description: 'Let a removed member rejoin', scope: 'owner', args: '<nickname>' },
  {
    command: 'setnickname',
    description: 'Set your nickname, or a member\'s with "<nickname> |" first',
    scope: 'owner',
    args: '[<nickname> |] [emoji] [name]',
  },
  { command: 'stats', description: 'Usage and delivery stats, default 30 days', scope: 'owner', args: '[days]' },
].map((c) => Object.freeze(c)));

/** A command at the start of a text: name, optional `@bot`, optional arguments. */
const COMMAND = /^\/([A-Za-z0-9_]{1,32})(?:@(\S+))?(?:\s+([\s\S]*))?$/;

/**
 * A parsed command.
 * @typedef {object} ParsedCommand
 * @property {string} name
 * @property {string} args trimmed text after the command
 * @property {'member' | 'owner'} scope
 */

/**
 * Parses a known command. Unknown commands, and commands addressed to
 * another bot by `@username`, return null: they get no reply and are never
 * relayed. Without `botUsername`, any `@username` suffix counts as another
 * bot's.
 * @param {unknown} text
 * @param {string} [botUsername] this bot's username, without "@"
 * @returns {ParsedCommand | null}
 */
export function parseCommand(text, botUsername) {
  if (typeof text !== 'string') return null;
  const m = COMMAND.exec(text);
  if (!m) return null;
  if (m[2] !== undefined && (!botUsername || m[2].toLowerCase() !== botUsername.toLowerCase())) return null;
  const name = m[1].toLowerCase();
  const entry = COMMANDS.find((c) => c.command === name);
  if (!entry) return null;
  return { name, args: (m[3] ?? '').trim(), scope: entry.scope };
}

/**
 * Returns the menu entries for `setMyCommands`.
 * @param {boolean} owner true for the owner's menu, which lists every command
 * @returns {Array<{ command: string, description: string }>}
 */
export function menuCommands(owner) {
  return COMMANDS
    .filter((c) => owner || c.scope === 'member')
    .map(({ command, description }) => ({ command, description }));
}

/**
 * Returns the command list as HTML, one command per line. /start is left
 * out: the reader has joined, or is told to send it.
 * @param {boolean} owner true to list the owner commands too
 * @returns {string}
 */
export function helpText(owner) {
  return COMMANDS
    .filter((c) => c.command !== 'start' && (owner || c.scope === 'member'))
    .map((c) => {
      const usage = c.args ? ` ${c.args}` : '';
      const what = c.description.charAt(0).toLowerCase() + c.description.slice(1);
      return escapeText(`/${c.command}${usage}: ${what}`);
    })
    .join('\n');
}

/**
 * Escapes text for Telegram's HTML parse mode. A copy of the escaper in
 * members.js, kept here so this module imports nothing.
 * @param {string} s
 * @returns {string}
 */
function escapeText(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
