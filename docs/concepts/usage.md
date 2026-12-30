# Usage

Usage is what the model calls, harness turns, image calls, videos, and browse
calls of a guild's agents have consumed: tokens, cost in US dollars,
and the number of calls. Every model reply in a [run](runs.md) records
its own tokens and cost, every subscription agent's turn its tokens on
its reply, and every image call, video, and browse call its own. Those numbers are
also added to running totals for the [agent](agents.md), its
[guild](guilds.md), its [organisation](organisations.md), and the
whole instance.

Usage is a record, not a budget. Core never stops a run because of
what it costs. Who pays for a call is the concern of the model
credentials an extension plugs in ([Model keys](model-keys.md)).

## Why it exists

Agents call models on their own, many times a day. The operator needs
to see what each agent costs, which guild spends the most, and what
the organisation spent this month.

## How it works

### Cost of one reply

Each model reply stores its token counts: input, output, and cache
reads (the part of the input the provider served from its cache). Its
cost comes from the provider when the provider reports one. Otherwise
it is computed from the model catalog's prices, with cache reads at
the cache-read rate. A model with no catalog price records a cost of
0, marked unavailable. A provider that is not billed, the local
endpoint, has no catalog price.

### Cost of a harness turn

A [subscription agent](agents.md#model-source)'s turn runs on the
operator's own subscription, which charges no price per token. Its
harness reports the tokens the turn spent over every model call it
made, and the turn's reply records them, a cost of 0, marked
`subscription` ([Harness turns](runs.md#harness-turns)). A turn that
ends before its CLI reports the whole turn, such as one cancelled,
timed out, or lost at a restart, records instead the tokens of the
model calls the CLI reported while it ran, marked as partial: a floor
of what the turn spent. A turn whose CLI reported neither, as Codex
and Cursor report nothing before their turn's end, records no tokens
and says so. The reply counts in the totals as one call when it
records tokens. No price is computed and the usage callback is not
called.

### Running totals

Each reply with usage, each image call, each video, and each browse call adds to five totals at
once:

```mermaid
flowchart LR
    reply["One model reply"] --> agent["Agent total"]
    reply --> guild["Guild total"]
    reply --> org["Organisation total"]
    reply --> global["Instance total"]
    reply --> month["Organisation, this month"]
```

The totals count since each scope was created. Deleting an agent drops
its own total; its guild, organisation, and instance totals keep what
it spent. Deleting a guild drops the guild's total and its agents';
the organisation and instance totals keep them.

### Daily rows

Each guild also has one row per UTC date, for the trend in
**Settings › Usage**. The insert that adds a message to the totals
adds it to the row of its guild and of the date it is made on:

- **Tokens in and out**: model, harness, image, video, and browse
  calls together. Cache reads are part of the input and count once.
- **Known cost**: what the totals count as cost. A call with no known
  price adds 0 and counts as **unpriced**. A harness turn has no
  price: it adds 0 and counts as a **subscription** turn.
- **Partial** turns: harness turns whose tokens are a floor.
- **Missing** turns: harness turns that reported no tokens. Each also
  counts as a **subscription** turn. They count here and in no total.
- **Failed runs**: a run counts once, in the guild its agent is in,
  on the date it first completes with a failure. It failed when its
  last error is of its latest generation and is not the run's cancel.
  The cancel of its pending wake-up is no error of the run: a run that
  ended on a cap counts as failed with or without one. A run
  whose later generation succeeded recovered and does not count, nor
  does a run that is still active, such as a direct run open for the
  operator's next message.

Daily rows start when the box takes the version that has them. Nothing
is filled in for earlier dates. A row names no agent, so what an agent
used stays with its guild when the agent is deleted. Deleting a guild
deletes its rows.

Model calls of the [Prompt Studio](prompt-studio.md) coach and of the
[Guild builder](guild-builder.md) belong to no agent. They count in the
organisation, monthly, and instance totals only, and in no daily row. The Studio coach
and the Builder each show as a row of their own.

### Image calls

An `image_generate` call asks the agent's image model for one image
([Images](../tools-and-connectors/native.md#images)). Its tool result
records the tokens and the cost the provider reported for it, and it
counts in the totals as one model call with those tokens and that
cost. A provider that reports no cost records a cost of 0, marked
unavailable: the catalog's prices are per text token and are not
applied to an image. A call that made no image records nothing. The
usage callback is called for each image, as for a model reply.

### Video calls

A `video_generate` call starts a job on the agent's video model
([Videos](../tools-and-connectors/native.md#videos)). The provider
reports the video's cost when the job completes, and no tokens. The
video counts in the totals as one model call with that cost when its
run is told of it: on the Video message that opens the run's next
turn, or, for a run that takes no more turns, when the job is closed.
A job that ended without a video counts nothing unless the provider
reported a cost for it. A provider that reports no cost records a cost
of 0, marked unavailable. The usage callback is called when the video
lands in the agent's home.

### Browse calls

A browse call drives a web page through a browsing service, which
spends tokens of its own and of the model it drives the page with.
Its tokens, cost, and call count are kept apart from model calls, and
its cost is also part of the total cost. A browse call that is
cancelled or stops at its time limit records no browser usage.

### For extensions

After every model completion, core reports the run, the model, the
tokens, the cost, and where the cost came from to the model
credentials' usage callback, when one is set. A failing callback is
logged and never fails the run
([Extension points](../architecture/extension-points.md)).

### Instances

Usage counts one logical agent across its
[instances](agents.md#instances). The agent's disk is the sum of its
instances' homes; `GET /api/agents/:agent_id/instances` gives each
one's `workspace_mib`.

## In the app

- **Agent › Usage**: the agent's totals since it was made, across every
  session: **Cost**, **Model calls**, **Input tokens**, **Output
  tokens**, **Total tokens**, and **Cache reads**, and **Browser**
  with its cost and call count once a browse call was counted, with
  when it was last counted. A line says the cost is what the provider reported, or
  the catalog rate when it reported none. Total tokens are input plus
  output; cache reads are counted apart. The same tab shows the disk
  the agent's home and its machine use ([Agent home](agent-home.md)).
- **Guild › Usage**: the guild's totals, the same figures, then
  each agent with its model calls, tokens, and cost. A name opens that
  agent's Usage tab. A line says deleted agents' spend stays in the
  organisation's usage.
- **Settings › Usage**: the organisation's totals, then each guild and
  its agents with calls and cost, and their browser calls and cost
  when there are any. The **Studio coach** and the
  **Builder** each have a row, and so does **Deleted guilds and
  agents**: what the organisation's total holds beyond the rows
  listed.
  **Agent activity in visible guilds** charts the last 30 UTC days,
  today included and in progress: tokens in and out, known spend, and
  failed runs. It sums the guilds the operator can see, without the
  Studio coach, the Builder, and deleted guilds, so it can differ from
  the totals above it. Days before daily counting began read
  **Unavailable**, and the day it began is partial. Partial tokens
  read **at least**; missing ones **incomplete data**, or **tokens not
  reported** when the day has no others. Usage without a price reads
  **price unavailable** or **no subscription price**, never $0. The
  highest day's figure above a chart's bars reads **at least** when any
  day's tokens or prices are incomplete, or **tokens not reported** or
  **no known spend** when nothing is known. Each chart holds its
  **Daily values** as a table.
- The **run flow** in a run's transcript shows the tokens and cost of
  each step and of the whole generation, and a reply its own. A harness
  turn's partial tokens read **at least**, and a turn with none
  **tokens not reported**
  ([Run transcript](run-transcript.md#run-flows)).

## Rules and limits

| Rule | Value or behaviour |
| --- | --- |
| Spend gate in core | none |
| Cost source | the provider's reported cost, else the catalog price, else 0 marked `unavailable`; a harness turn 0 marked `subscription` |
| Browse calls | counted apart from model calls; their cost is part of the total cost |
| Cache reads | priced at the cache-read rate; part of input tokens |
| Total tokens | input plus output |
| Counted from | each scope's creation |
| Deleting an agent | drops its own total; parent totals keep its spend |
| Deleting a guild | drops the guild's and its agents' totals; organisation and instance keep them |
| Monthly totals | per organisation, by UTC month |
| Daily rows | per guild, by UTC date, from the date the box began to count them; deleted with the guild |
| Trend | the last 30 UTC dates, summed over the guilds the caller can see |
| Failed runs | one per run, on the date it first completes with a failure; cancelled and recovered runs do not count, and a cancelled wake-up does not hide a failure |
| Usage callback failure | logged; the run goes on |

## Reference

### Per message

Each assistant row with usage stores:

- `metadata.usage`: `input_tokens`, `output_tokens`,
  `cache_read_tokens`, and `cache_write_tokens` where the source
  reports cache writes, which the counters do not keep; the cache's
  reads and writes are part of `input_tokens`;
- `metadata.cost_usd`;
- `metadata.cost_source`: `provider`, `catalog`, `unavailable`, or
  `subscription` for a harness turn;
- on a harness turn's reply, `metadata.usage_extent`: `complete` for
  the CLI's report of the whole turn, `partial` for the tokens of the
  model calls it reported before the turn ended without that report,
  or `none`, with no `metadata.usage`, when it reported neither;
- `metadata.pricing_version`, the catalog's date, whenever the
  provider reported no cost;
- `messages.cost_usd`, a column for accounting queries.

Each tool row of a browse call stores `metadata.browser_usage`:
`model`, the browsing service's `jev_input_tokens`,
`jev_output_tokens`, and `jev_cost_usd`, the driving model's
`llm_input_tokens`, `llm_output_tokens`, and `llm_cost_usd`, and
their sum `cost_usd`, which is also its `messages.cost_usd`, and
`has_unpriced_part` when a part of the call had no known price and
counts as 0.
Each tool row of an image call that made an image stores
`metadata.image_usage`: `model`, `input_tokens`, `output_tokens`,
`cost_usd`, which is also its `messages.cost_usd`, and `cost_source`
(`provider` or `unavailable`).
Each Video message of a job the provider reported a cost for stores
`metadata.video_usage`, with the same fields, its token counts 0.
`messages.cost_usd` is NULL on system rows, on every other user row,
and on every other tool row.

### Counters

The same insert increments rollup counters in `usage_counters`, one
row per `(scope, scope_id)`:

| Scope | `scope_id` |
| --- | --- |
| `agent` | the agent id |
| `guild` | the guild id |
| `org` | the organisation id |
| `global` | empty: the instance as a whole |

Each counter holds `input_tokens`, `output_tokens`,
`cache_read_tokens`, `cost_usd`, `calls`, `browser_input_tokens`,
`browser_output_tokens`, `browser_cost_usd`, `browser_calls`, and
`updated_at`. A model reply adds its tokens and cost and one to
`calls`. A browse call adds its `jev` and `llm` tokens to the browser
token columns, its cost to both `browser_cost_usd` and `cost_usd`,
and one to `browser_calls`, leaving `calls` as it is.
`org_monthly_usage` holds the same figures per `(org_id, month)`, the
month being the UTC `YYYY-MM`. It also counts `studio_builder_runs`,
the Studio coach and Builder generations of the month, which the
organisation policy's `monthlyCoachRuns` caps. Core sets no cap.

Deleting an agent deletes its `agent` counter row and its messages.
Deleting a guild deletes its `guild` counter row and its agents'.
Parent totals stay.

Studio coach and Builder calls increment the `org` and `global`
counters and `org_monthly_usage`, not an agent or guild counter. The
organisation listing's `studio` entry is summed from the
organisation's Studio session messages, and its `builder` entry from
its Builder session messages, null when the Builder has spent
nothing. Its `archived` entry is the organisation total minus the
listed guilds, `studio`, and `builder`, each figure floored at zero,
and null when nothing is left. It therefore holds deleted guilds and
agents, and guilds the caller cannot see.

### Daily usage

`guild_daily_usage` holds one row per `(guild_id, day)`, the day being
the UTC date: `input_tokens`, `output_tokens`, `cost_usd`,
`failed_runs`, `subscription_reports`, `unpriced_reports`,
`partial_reports`, `missing_token_reports`, and `updated_at`. The
token columns include browse tokens. `daily_usage_collection` holds
one row, whose `started_at` is when the migration that made the tables
ran.

A run whose failure was counted has `usage_failure_counted` in its
`metadata`, set in the transaction that completes it, so completing it
again counts nothing. A run whose last error is `generation.cancelled`
was cancelled and did not fail. `wake.cancelled`, recorded after the
cap error when a capped run's pending wake-up is cancelled, and
`memory.full`, a process stopped for memory, are passed over: the error
before them decides.

### HTTP

| Route | Returns |
| --- | --- |
| `GET /api/agents/:id/usage` | the agent's totals, `workspace_mib`, `max_workspace_mib`, and `machine`, the one that stores its homes, with its own disk figures |
| `GET /api/guilds/:id/usage` | the guild's totals and `agents`, each with its totals |
| `GET /api/usage` | `{ organisation }`: the current organisation's totals, `studio`, `builder`, `archived`, and `guilds` with their `agents`, limited to the guilds the caller can see |
| `GET /api/usage/daily` | `{ collection_started_at, days }`: 30 UTC dates, oldest first, summed over the guilds of the current organisation the caller can see |

Each set of totals carries `input_tokens`, `output_tokens`,
`cache_read_tokens`, `total_tokens`, `cost_usd`, `calls`,
`browser_input_tokens`, `browser_output_tokens`, `browser_cost_usd`,
`browser_calls`, and `updated_at` (null before the first call).
`total_tokens` is model input plus output.

Each entry of `days` carries `date` (`YYYY-MM-DD`), `in_progress` (true
on today alone), `coverage`, and the eight counts of a daily row.
`coverage` is `unavailable` before the date of
`collection_started_at`, where every count is null; `partial` on that
date; and `complete` after it, where an idle day's counts are 0. The
route takes no parameters. A caller who can see no guild gets zeros.

### Usage callback

`ModelCredentials.onUsage(usage)` is called once per completion with
`{ run_id, model, usage: { input_tokens, output_tokens,
cache_read_tokens }, cost_usd, cost_source }`. Core keeps no spend
gate.

### Code

- `apps/orchestrator/src/usage/index.ts`: counters, totals, the usage tree
- `apps/orchestrator/src/db/usage.ts`: the counters, the daily rows,
  what a message adds to them, and when a run counts as failed
- `apps/orchestrator/src/usage/daily.ts`: the 30-day series
- `apps/orchestrator/src/llm/cost.ts`: catalog pricing
- `apps/orchestrator/src/browse/cost.ts`: a browse call's
  `browser_usage`
- `apps/orchestrator/src/llm/credentials.ts`: `onUsage`
- `apps/orchestrator/src/usage/view.ts`: the organisation, guild, and agent listings, and the organisation's trend
- `apps/web/src/features/settings/usageTrend.ts`: what the charts show
