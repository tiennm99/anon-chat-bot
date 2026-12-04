# Limits

The constants named here live in `tgcloud/lib/config.js` unless a file is
given.

## Telegram limits the bot relies on

| Limit | Value | Where |
|---|---|---|
| Message text | 4096 UTF-16 units | `TEXT_LIMIT` in `lib/render.js` |
| Media caption | 1024 UTF-16 units | `CAPTION_LIMIT` in `lib/render.js` |
| Global send rate | about 30 messages per second | not enforced: sends run about 3 per second |
| 429 Too Many Requests | `retry_after` seconds | stored as `throttle_until`; queued copies pause until then |
| Command menu | command 1–32 characters, description 1–256 characters | `lib/commands.js` |

Text and caption lengths are counted in UTF-16 units, as Telegram counts them.
A text that does not fit with the nickname header is split: the first
message holds the header and as much text as fits, the rest follows. A
caption that does not fit keeps only the header, and the text follows as its
own message. Every message after the first opens with an italic "↳" line
naming the author, so no message starts with the author's own text and none
can pass for another member's post.

## Platform measurements

Measured on a test bot through `tgcloud run` (the CLI path):

| Item | Result |
|---|---|
| Invocation timeout | about 30 s wall clock, then the invocation is killed |
| `Date.now()` | advances across awaited calls, not during pure CPU work |
| `setTimeout`, `queueMicrotask`, `performance` | absent |
| `TextEncoder`, `crypto` | present |
| DB write | about 17 ms; a read about 2 ms |
| Bot API call that reaches Telegram | about 290 ms mean, with stalls of 1–3 s in about 3 % of calls |
| Writes with `RETURNING` | accepted through `db.run` only; `db.all` refuses them as writes |
| Single-statement claim, partial indexes, `CHECK` | accepted |

A Bot API call can also hang until the invocation is killed. With no
`setTimeout` it cannot be raced; the claim lease (`LEASE_S`) is what recovers
its rows.

Not yet measured:

- whether `Intl` time zones exist;
- the timeout on the webhook path, which may differ from `tgcloud run`;
- whether Telegram resends an update after a handler throws or is killed;
- concurrency and per-chat ordering of invocations;
- which index the deployed database uses for the claim and expiry queries
  (on a small, un-analyzed database they use `idx_deliveries_state`, not the
  partial index; neither scans `deliveries`);
- whether `copyMessage` keeps `caption_entities`, and whether a reaction
  shows in a private chat.

`docs/development.md` lists how to measure them.

## Budgets

Each invocation gets one budget, shared by the handler's replies and the
drain:

- `SEND_BUDGET` = 60 Bot API calls. It counts calls, not recipients: a copy
  sent as two parts costs two.
- `TIME_BUDGET_MS` = 20 s, checked before each claim and each call. It leaves
  about 10 s under the measured 30 s for one stalled call, releasing unsent
  claims and pruning.

One delivered copy costs about 0.31 s (one send plus one DB write), so 60
calls take about 19 s at the mean.

`MAX_ACTIVE_MEMBERS` = 100 (the owner is not counted) is coupled to the
budget: one post fans out to up to 99 copies, and each invocation sends at
most 60, so a full group needs two invocations per post. Raise or lower the
cap and the two budgets together, from measured costs.

`SEND_GAP_MS` = 35 ms is a pause between sends, applied only where
`setTimeout` exists. It never applies on the platform today.

## Spill

Whatever does not fit one invocation's budget stays `pending` and goes out
when the next update arrives, from any member, or when someone runs
`npx tgcloud run endpoints/drain '{}'`. There is no cron. After a 429 the
drain sends no queued copy until `throttle_until` passes, and then only when
the next update or drain comes. Command replies and reactions in later
invocations are still attempted.

A copy that is still undelivered an hour after its post (`DELIVERY_TTL_S`) is
marked `expired`. The post itself stays in `/messages`.

Other bounds: `LEASE_S` = 60 s before an unfinished claim is taken again,
`MAX_ATTEMPTS` = 5 per copy, backoff of 2, 4, 8 and 16 s between attempts.

## Design notes

- `/stats 0` covers all kept data, which is the last 90 days
  (`STATS_MAX_DAYS`): usage counters older than that are pruned. A number
  above 90 is clamped to 90.
- The budgets count Bot API calls and wall-clock time per invocation, sized
  from the measured per-call and per-row cost above, because the platform
  publishes no timeout or rate limit for invocations.
- Captions are limited to 1024 UTF-16 units, Telegram's real caption limit.
- Renames per day count only the member's own `/newnickname`; the owner's
  `/setnickname` renames of a member do not use up that member's limit.
- The local day (renames per day, `/stats` days) uses a fixed offset,
  `UTC_OFFSET_MINUTES`, because the isolate does not guarantee `Intl` time
  zones.
- Files are not downloaded: copies use `copyMessage`, with a `send<kind>` by
  the stored file id when Telegram refuses the copy with a 400 or 403.
- Queued copies of a banned author are skipped. Copies of a member who left on
  their own are still delivered.
