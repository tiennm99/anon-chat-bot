# CLAUDE.md

Orientation for AI coding assistants (and humans) working in this project.
`AGENTS.md` links to this file. For the full SDK reference (db, Bot API,
fetch), see [docs/tgcloud-sdk.md](docs/tgcloud-sdk.md). What the bot does and
how it is built: [README.md](README.md) and [docs/](docs/architecture.md).

## Project rules

- **Pure libraries, injected platform.** No module in `tgcloud/lib/` imports
  `sdk` or `sdk/db`; only handlers, endpoints and `schema.js` do. Lib modules
  take `db`, `api` and the clock as arguments, so tests run them on `node:sqlite` and a
  fake Bot API. Keep it that way.
- **All SQL lives in `tgcloud/lib/store.js`.**
- **Single-statement invariants.** The platform documents no transactions.
  Every invariant holds through one statement: a unique index, a `CHECK`, an
  `INSERT … ON CONFLICT`, or a compare-and-set `UPDATE … RETURNING` (the
  `rev` column on `members`, the claim stamp on `deliveries`). Never rely on
  a read followed by a write staying consistent.
- **Writes with `RETURNING` go through `db.run`** and read `.rows`; `db.all`
  refuses them.
- **Partial indexes:** a query that should use one repeats its `WHERE` term
  word for word (see the comment on `deliveries` in `tgcloud/schema.js`).
- **Every Bot API call takes one call from the invocation's budget**
  (`newBudget`, `charge` in `lib/relay.js`), handler replies included.
- **CLI-only endpoints.** Every endpoint refuses a call that carries
  `ctx.initData`: this bot has no Mini App, and endpoints are run only with
  `npx tgcloud run`.
- **Nothing personal in the repo:** no owner id, token, app id or domain. The
  owner id is stored in the database by `endpoints/setOwner`.
- **Tunables live in `tgcloud/lib/config.js`;** the reasons behind them are in
  `docs/limits.md`. Change `SEND_BUDGET`, `TIME_BUDGET_MS` and
  `MAX_ACTIVE_MEMBERS` together.
- Before a commit: `npm run lint` and `npm test` pass. New behaviour gets a
  test under `test/`.

<!--
Origin: everything below is adapted from the `src/templates/AGENTS.md`
template of the `@tgcloud/cli` npm package (MIT, Copyright (c) 2026 Telegram
Messenger; see NOTICE), with the Mini App parts removed.
-->

## What this project is

A **Telegram bot** running on Telegram's serverless platform. You write
JavaScript modules (database schema, shared library code, update handlers); the
platform runs them in a V8 isolate. The `tgcloud` CLI syncs this local project
with the bot's cloud environment — think `wrangler`/`vercel` + `drizzle-kit`.

There is no server to run locally and no `node_modules` to import from at runtime:
the only things available inside a module are the platform SDK and other modules
in this project.

## Layout

Everything the platform runs lives in the **`tgcloud/`** folder. The rest of the
project root is local only (tests, config, docs).

| Path                  | What it is                                                        |
|-----------------------|-------------------------------------------------------------------|
| `tgcloud/schema.js`   | Database schema — tables as **named exports**. One file.          |
| `tgcloud/lib/`        | Shared modules. Subdirectories allowed (`lib/internal/util.js`).  |
| `tgcloud/handlers/`   | Update handlers, **one level only**. Names match Telegram Bot API update types (`message`, `callback_query`, …). |
| `tgcloud/endpoints/`  | Functions run with `npx tgcloud run endpoints/<name>`, **one level only**. |
| `tgcloud.jsonc`       | Project config.                                                   |
| `docs/`               | Reference docs (this project's, for you). Not deployed.           |
| `.tgcloud/`           | CLI state (credentials, snapshot, cached layout). **Never edit or read from here** — it's gitignored machine state. |

Only `.js` files under `tgcloud/` (`schema.js`, `lib/`, `handlers/`, `endpoints/`)
are deployed. Everything else (Markdown, config, tests, `.tgcloud/`) is
local-only. Module names are relative to `tgcloud/`: the file
`tgcloud/handlers/message.js` is the module `handlers/message`.

## Endpoints

- `export default async function (input, ctx)` — `input` is the JSON body (an
  object); the return value goes back as JSON.
- Refuse with `throw new EndpointError('Not available', { code: 'CLI_ONLY' })`
  (`import { EndpointError } from 'sdk'`). Any other exception → generic
  `500`; never rely on its message reaching the caller.
- Names: letters, digits, `_`, not starting with a digit (`setOwner`).
  Scaffold with `npx tgcloud add endpoints/<name>`; run with
  `npx tgcloud run endpoints/<name> '{}'`.

## Module system — the rules that bite

- **Import project modules by relative path WITH the `.js` extension; import
  the SDK by name.** (from `tgcloud/handlers/message.js`:)
  - ✅ `import { members } from '../schema.js'`
  - ✅ `import { intake } from '../lib/relay.js'`
  - ✅ `import { db, api, fetch } from 'sdk'` / `import { eq, sql } from 'sdk/db'`
  - ❌ `import { members } from '../schema'` → a relative import must end in `.js`
  - ❌ `import x from '../../test/x.js'` → nothing outside `tgcloud/` is reachable
  - A module's *name* is its path inside `tgcloud/` without `.js` (`lib/relay`);
    `tgcloud run` takes it, and `from 'lib/relay'` (no extension) also resolves —
    but write relative imports.
- **No filesystem, no npm packages** at runtime. Only `sdk` (and its submodules
  like `sdk/db`) and your own project modules exist.
- A handler module's `export default` is what the platform invokes, with the
  update's **payload** as the first argument — for `handlers/message` that's the
  `Message` (i.e. `update.message`), for `handlers/my_chat_member` the
  `ChatMemberUpdated`, and so on. The full `Update` (with `update_id`) is on the
  second argument: `ctx.update`. An endpoint's `export default` gets
  `(input, ctx)` — see *Endpoints* above.

## Platform SDK (`import … from 'sdk'`)

- **`db`** — the database (query builder + schema DSL). Full API: [docs/tgcloud-sdk.md](docs/tgcloud-sdk.md).
- **`api`** — the Telegram Bot API. `api.<method>({...})` (e.g. `api.sendMessage`,
  `api.getMe`) returns the **unwrapped** result and **throws `BotApiError`** on
  failure (`import { BotApiError } from 'sdk'`; it has `.code`/`.description`/`.parameters`).
- **`fetch`** — outbound HTTP, web-`fetch`-like (`res.status/ok`, `res.json()`,
  `res.text()`, streaming via `for await`, redirects followed).
- **`EndpointError`** — the one way an endpoint refuses a call (see *Endpoints*).

## Database — the rules that bite

Full API in [docs/tgcloud-sdk.md](docs/tgcloud-sdk.md). The non-obvious parts:

- **Every DB call is async — always `await`.** `.all()`, `.get()`, `.values()`,
  `.run()`, `db.$count()` and the raw `db.run/all/get` all return Promises.
- **No foreign keys.** `.references()` and `foreignKey()` **throw at declaration**
  — the runtime runs with FKs off, so they'd be silently inert. Enforce integrity
  in application code (delete children before parents, etc.).
- **Drops happen only via `.deprecated('reason')`** on a column/table/index.
  Deleting the declaration does *not* drop anything.
- **Type changes aren't automatic** — do them by hand with `db.run(...)`.

## Deploy & migrate workflow

**Deploying never touches the database.** Schema sync is a separate, explicit step.

The CLI is a local dev-dependency, so run it with `npx tgcloud <command>` (or use
the `npm run` scripts in package.json — e.g. `npm run deploy`, which pushes,
migrates and registers the command menus):

```
npx tgcloud status     # what changed locally vs the cloud
npx tgcloud push       # deploy modules to the cloud
npx tgcloud migrate    # apply tgcloud/schema.js changes to the database (interactive)
npx tgcloud run <module> [args]   # execute a handler or endpoint server-side
npx tgcloud pull       # bring the local project in line with the cloud
npx tgcloud login      # link this project to a bot
npx tgcloud webhook    # show the bot's webhook and whether it matches your handlers
```

After you change `tgcloud/schema.js`, `push` reports what the DB *would* change but applies
nothing — run `npx tgcloud migrate` to actually apply it.

The platform manages the bot's webhook for you, derived from your deployed
`handlers/*`, and refreshes it on `push`. If it ever drifts — e.g. someone called
`setWebhook` with the raw bot token — `npx tgcloud webhook` shows the mismatch and
`npx tgcloud webhook sync` repairs it.
