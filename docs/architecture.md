# Architecture

The bot is a set of JavaScript modules under `tgcloud/` that Telegram
Serverless runs in a V8 isolate, one invocation per update. Storage is the
platform's SQLite database (`sdk/db`). There is no server, cron, queue or
timer: every invocation does its own work, then drains as much of the
delivery queue as its budget allows.

## Layout

| Path | What it does |
|---|---|
| `tgcloud/schema.js` | The six tables (below) |
| `tgcloud/handlers/message.js` | Private-chat messages: commands, relay intake, then drain |
| `tgcloud/handlers/my_chat_member.js` | A user blocking the bot: marks them blocked, queues a "left" notice, then drain |
| `tgcloud/endpoints/setOwner.js` | CLI only: stores the owner's user id and registers the menus |
| `tgcloud/endpoints/registerMenu.js` | CLI only: registers the command menus; run by `npm run deploy` |
| `tgcloud/endpoints/drain.js` | CLI only: drains the queue when no update arrives to do it |
| `tgcloud/lib/config.js` | Tunable constants: member cap, budgets, lease, TTL, limits |
| `tgcloud/lib/relay.js` | Intake, notice fan-out, the drain loop and its budget |
| `tgcloud/lib/render.js` | How a stored post becomes Bot API calls (header, entities, captions) |
| `tgcloud/lib/store.js` | Every SQL statement |
| `tgcloud/lib/members.js` | `/start`, `/stop`, `/nickname`, `/newnickname`, `/help`, blocks |
| `tgcloud/lib/moderation.js` | Owner commands `/whois`, `/ban`, `/unban`, `/setnickname` |
| `tgcloud/lib/backlog.js` | `/messages` |
| `tgcloud/lib/stats.js` | Owner `/stats` |
| `tgcloud/lib/commands.js` | The command table behind parsing, `/help` and the menus |
| `tgcloud/lib/menu.js` | Registers the member menu and the owner's chat-scoped menu |
| `tgcloud/lib/nickname.js`, `words.js` | Random nicknames (emoji + trait + animal) |
| `tgcloud/lib/time.js` | Local day at a fixed UTC offset |
| `test/` | Vitest tests; `test/fakes/` stand in for `sdk` and `sdk/db` |

No module in `lib/` imports `sdk` or `sdk/db`. The `lib/` modules get the
database, the Bot API and the clock passed in, so tests run them against
Node's built-in `node:sqlite` and a fake Bot API.

## Data flow

1. **Update.** Telegram delivers a `message` or `my_chat_member` update to
   its handler. Only private chats with a real user count; everything else is
   ignored.
2. **Handler.** Text starting with `/` is a command: a known one runs at most
   once per update (`processed_updates`, which also guards block updates), an unknown one is ignored and never
   relayed. Owner commands from anyone else get no reply. Any other message
   goes to relay intake.
3. **Store.** Intake checks that the sender is an active member and that the
   message is text or a supported file kind. It inserts one `posts` row,
   unique on the source chat and message id, so a redelivered update stores
   nothing twice. Join, return and leave notices are `posts` rows too.
4. **Deliveries.** One `INSERT … SELECT` queues a `deliveries` row for every
   other active member, unique on post and recipient. The author's message
   gets a 👌 reaction (💔 and a reason when it is refused).
5. **Drain.** At the end of every invocation the drain claims rows in one
   statement: each recipient's oldest open row, if it is ready. It sends each
   copy as one or two Bot API calls (text with the nickname header; a file
   through `copyMessage` with the header in its caption; a header message
   first for stickers and video notes; a long text or caption split in two,
   the second message opening with an italic "↳" line naming the author),
   marks it `sent`, and stops
   when the call or time budget runs out or Telegram answers 429. Claimed rows
   that were not sent go back to `pending`. Then the tables are pruned.

A delivery goes `pending` → `sending` (claimed) → `sent`, `skipped`
(recipient no longer active, or author banned), `failed` (attempts used up,
or a 400 that the `send<kind>` by file id fallback also gets; a copy
refused with a 400 or 403 always tries that fallback) or `expired`
(older than `DELIVERY_TTL_S`). Any other failed send retries with exponential
backoff. A claim whose invocation died is
reclaimed after `LEASE_S`, and that reclaim counts as an attempt. A 403 or
"chat not found" marks the recipient blocked and queues a "left" notice; for
a copy only the fallback's error counts, because the copy's error may come
from the author's chat.

## Schema

| Table | Holds | Bounded by |
|---|---|---|
| `settings` | `owner_id`, `throttle_until`, `last_error` | fixed keys |
| `members` | One row per user who ever joined: status, nickname, emoji, unique nickname key, history (JSON, last 10), `rev` for compare-and-set | users |
| `posts` | Relayed messages and notices: text, entities, file id, header | the latest 100 messages; notices once fanned out |
| `deliveries` | One copy owed to one recipient: state, attempts, backoff, claim stamp | finished rows pruned after a day |
| `processed_updates` | Update ids of commands and block updates already handled | pruned after two days |
| `usage` | Per-day chat and command counts for `/stats` | pruned after 90 days |

Member status is one of `active`, `stopped`, `blocked`, `banned`. Every
invariant holds through a single statement: unique indexes, `CHECK`
constraints and compare-and-set `UPDATE … RETURNING`, since the platform
documents no transactions. There are no foreign keys; the code keeps
references consistent.
