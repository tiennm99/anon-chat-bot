# anon-chat-bot

An anonymous group chat as a Telegram bot. Anyone who sends `/start` to the bot
joins one group under a random nickname with an emoji avatar ("🦊 Playful
Fox"); text and files they send are relayed to every other member under that
nickname. The bot runs on [Telegram Serverless](https://core.telegram.org/bots/serverless)
(`tgcloud`) with its built-in SQLite database: there is no server to run.

## Quick start

Requires Node.js 24 or newer.

1. Create a bot with [@BotFather](https://t.me/BotFather) and enable
   **Serverless** in its bot settings.
2. Install and link the project to the bot. `login` asks for the CLI token from
   BotFather's Serverless menu and keeps it in the gitignored `.tgcloud/` folder.

   ```sh
   npm install
   npx tgcloud login
   ```

3. Deploy: push the code, create the tables (`migrate` asks to confirm) and
   register the command menu.

   ```sh
   npm run deploy
   ```

4. Make yourself the owner, so the owner commands work for you:

   ```sh
   npx tgcloud run endpoints/setOwner '{id: <your user id>}'
   ```

Then send `/start` to the bot.

## Commands

Members: `/start`, `/messages`, `/nickname`, `/newnickname`, `/stop`, `/help`.
Owner: `/whois`, `/ban`, `/unban`, `/setnickname`, `/stats`. `/help` lists
them with their arguments.

## Docs

- [Architecture](docs/architecture.md): layout, data flow and schema
- [Limits](docs/limits.md): Telegram and platform limits, budgets, spill
- [Development](docs/development.md): lint, tests and running on the platform
- [Known issues](docs/known-issues.md)
- [tgcloud SDK reference](docs/tgcloud-sdk.md)

## License

Apache-2.0, see [LICENSE](LICENSE).

Third-party: `docs/tgcloud-sdk.md` and parts of `CLAUDE.md` come from the
`@tgcloud/cli` templates under the MIT License; see [NOTICE](NOTICE).
