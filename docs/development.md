# Development

## Checks

```sh
npm run lint   # ESLint with JSDoc rules
npm test       # Vitest
```

The tests need no bot and no network. `vitest.config.js` maps `sdk` and
`sdk/db` to the fakes in `test/fakes/`: the schema DSL builds real DDL and runs
it on Node's built-in `node:sqlite`, and the Bot API is a recorder that tests
script per method. CI runs `npm ci`, the lint and the tests on every push and
pull request to `main`.

## Running on the platform

```sh
npx tgcloud status                        # local changes against the cloud
npm run deploy                            # push, migrate, register the menus
npx tgcloud run endpoints/drain '{}'      # send queued copies now
npx tgcloud webhook                       # should list message and my_chat_member
```

**`tgcloud run` is not a sandbox.** It runs your local files on the platform
against the bot's real database and sends real messages to real users. Try
changes on a throwaway test bot with its own login, never on a bot people use.

`push` only reports schema changes; `migrate` applies them and asks first.
Schema changes stay additive: drop a column, table or index only through
`.deprecated()`.

## Automatic deploy

Every push to `main` deploys once lint and tests pass (the `deploy` job in
`.github/workflows/ci.yml`): `tgcloud push --force`, `tgcloud migrate --safe`,
then `npm run register-menu`. It needs the repository secret `TGCLOUD_TOKEN`,
the bot's CLI token from BotFather's Serverless menu. `--safe` applies only
safe schema changes; a change the CLI flags as a warning needs a manual
`npx tgcloud migrate`.

## Measurement checklist

Some platform behaviour is not measured yet (`docs/limits.md`). On a test bot
with two test accounts, record each result in `docs/limits.md`:

1. Deploy, set the owner, check `npx tgcloud webhook`.
2. **Webhook-path timeout:** a large fan-out triggered by a real message;
   compare how many copies one invocation sends with the `tgcloud run`
   figure.
3. **Redelivery:** make a handler throw once (or exceed the timeout) and see
   whether Telegram sends the update again.
4. **Concurrency and ordering:** send several messages quickly from one
   account and check the order the others receive them in.
5. **Per-row cost:** time a fan-out to the test accounts.
6. **Query plans:** run `EXPLAIN QUERY PLAN` on the claim and expiry
   statements through `db.run` on the deployed database.
7. **Globals:** whether `Intl` time zones exist (`setTimeout` is absent).
8. **Copies:** whether `copyMessage` keeps `caption_entities` (bold or links
   in a photo caption), and whether the 👌 reaction shows in a private chat.
9. Tune `SEND_BUDGET`, `TIME_BUDGET_MS` and `MAX_ACTIVE_MEMBERS` together from
   the results.
10. **Smoke test:** join with both accounts, relay text and a photo, see the
    join and leave notices, `/messages`, `/newnickname`, and as owner
    `/whois`, `/ban`, `/unban` and `/stats`. `/stats` queue health should
    show no stuck pending rows.
