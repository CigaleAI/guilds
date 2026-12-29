# Preview an agent with a run history

An agent's sessions are listed in its **History** and counted in its
**Routine** tab, and a session's status changes there while it runs. A
preview ([CI](development.md#ci)) can carry agents on a scripted model
with finished runs, and a message that keeps a run generating for
twenty seconds, so a tester can walk this in the browser with no call
to a model provider.

The model is a server in one container, `runs-history`
(`scripts/preview/runs-history/`). It belongs to the preview and goes
with it. It is not in the orchestrator image or the product stack,
publishes no port, and has no route to the internet. The orchestrator
calls it as it calls any local endpoint.

## Opt in

- **On a pull request**: add the label `preview-runs-history`, then the
  label `preview`. The label is read when a preview starts. On a
  running preview it takes effect at the next push, or when `preview`
  is removed and added again.
- **Locally**: `PREVIEW_RUNS_HISTORY=1 make preview`, with the
  variables a preview needs.

With any other value, or none, the preview has no such container,
network, or seed. When the orchestrator refuses the scripted model, the
fixture is left out with a line in the log.

Use one label that sets the organisation's **Local endpoint** provider
per preview. A preview with this label and
[`preview-fake-coach`](preview-fake-coach.md),
[`preview-fake-mcp`](preview-fake-mcp.md), or
[`preview-instances-hold`](preview-instances-hold.md) is refused before
anything starts. The seed also fails the preview when it finds the
provider already set, and leaves the provider as it is.
[`preview-stale-mcp`](preview-stale-mcp.md) can be added to this label.

A failed seed fails the preview on purpose, because the fixture is
useless without its history. This includes runs that cannot start
because no agent machine can start, for example when the runtime image
could not be pulled.

## What it holds

The organisation's **Local endpoint** provider is the scripted model,
with one model id for each tester. The organisation's default model
stays the preview's own.

There is one bundle for each tester. Use only your own.

| Tester | Guild | Agent | Model |
| --- | --- | --- | --- |
| `dev` | `test-runs-dev` | `test-runs-dev` | `local/test-runs-dev` |
| `lead` | `test-runs-lead` | `test-runs-lead` | `local/test-runs-lead` |
| `emmanuel` | `test-runs-emmanuel` | `test-runs-emmanuel` | `local/test-runs-emmanuel` |

Each agent has 13 finished runs. The oldest is the one run of its
routine `test-daily`. The 12 after it are chats, whose messages are
`test-old-01` to `test-old-12`, in that order.

The routine is daily, and its next wake-up is about 23 hours after the
seed, so it does not run by itself during the preview.

The seed starts the runs one after another through the routes the app
uses, and waits for each to finish. It fails the preview when a run
ends with an error or when the runs take longer than 10 minutes in
all. It refuses a preview that already has one of these guilds.

## How the model answers

The answer follows from the last message. The model calls a tool only
for a message with `fail`.

| The last message | The answer |
| --- | --- |
| Yours, with `slow` and a word that starts with `test-`, and no `fail` | After 20 seconds, `scripted-model: finished test-…` |
| Yours, with `fail` and such a word, and no `slow` | At once, a call of `note_get` that fails |
| Yours, with `slow`, `fail` and such a word | After 20 seconds, the same call |
| The result of that call | At once, `scripted-model: failed read test-…`; `scripted-model: read test-…` if the call did not fail |
| Yours, with such a word and neither `slow` nor `fail` | At once, `scripted-model: done test-…` |
| A routine's wake-up, with such a word in its instruction | At once, `scripted-model: routine result test-…` |
| Anything else | Says which words it understands |

The words are in lower case, and the first `test-` word counts. An
agent's name after an `@` is not one. `slow` and `fail` count only as
whole words: `failed` and `fail-x` are not `fail`.

`note_get` is the agent's own tool that reads one note. The call names
the note `org/org_test_missing/test-missing-test-….md`, in an
organisation that does not exist, so the orchestrator refuses it with
`artifact is not in this organisation`. It writes nothing, reaches no
network, and needs no access the agent does not have. When the agent's
**Notes** tools are off, the model answers
`scripted-model: this run does not offer the tool note_get` in place of
the call.

## Walk

### Refresh a long history

1. Open the guild `test-runs-<tester>`, then its agent
   `test-runs-<tester>`. The **Chat** tab opens.
2. Click the clock, **Session history**. **History** opens with
   **All** 13, **Direct** 12 and **Routine** 1. The times go from the
   newest to the oldest. The last row is `test-daily`, and reads
   `Completed`. The others are `Direct session`, and read `Open`: a
   chat takes more messages after its reply.
3. Reload the page. The same 13 sessions are listed in the same order.
4. Click the first row. The session has the message `test-old-12` and
   the reply `scripted-model: done test-old-12`.
5. Click the last row, `test-daily`. The session ends with
   `scripted-model: routine result test-daily-result`.
6. Open the **Routine** tab. `test-daily` has **Wake-ups** 1. Click the
   time beside **Last wake**. The same session opens, with the same
   result.

### Live activity completes

1. In the agent's **Chat**, click the plus, **New session**, and open
   **Session history** if it is closed.
2. Send `slow test-live`. A new `Direct session` is the first row, and
   reads `Generating`. **All** is 14.
3. Leave the page as it is, without a reload. After about 20 seconds
   the reply `scripted-model: finished test-live` appears, and the row
   reads `Open`.
4. **All** is still 14, and the session is listed once.
5. Reload the page. The list and the reply are the same.

### Fast tool failure

1. In the agent's **Chat**, click the plus, **New session**.
2. Send `fail test-fast`. Leave the page as it is, without a reload.
3. The reply `scripted-model: failed read test-fast` appears, and the
   **Chat** stops showing the run as running. The generation's header
   reads `1 tool call` and `1 failed`.
4. Still without a reload, click **Expand all** in the generation's
   header, then the `note_get` call. It opens onto **The tool failed**,
   with `artifact is not in this organisation`.
5. Reload the page. The failed call and the reply are the same, each
   once.

### Delayed failed tool call

1. In the agent's **Chat**, click the plus, **New session**.
2. Send `slow fail test-late`. The **Chat** shows the run as running.
   Leave the page as it is, without a reload.
3. After about 20 seconds the failed `note_get` call and the reply
   `scripted-model: failed read test-late` appear, and the **Chat**
   stops showing the run as running.
4. Still without a reload, click **Expand all** in the generation's
   header, then the `note_get` call. It opens onto **The tool failed**,
   with `artifact is not in this organisation`.
5. Reload the page. The failed call and the reply are the same, each
   once.

## Limits

- A run needs the agent's machine. A preview whose runtime image could
  not be pulled has no finished runs to show, and the seed fails it.
- The runs are made when the preview starts, so all of them are minutes
  apart, and older only relative to each other.
- A machine stops when it is idle for a while. The next message starts
  it again, which adds to the time the run generates.
- Each test of a live run adds a session, and so does **Trigger now** on the
  routine. The counts above are those of a bundle nobody used yet.
- The preview's other agents stay on the provider of `PREVIEW_MODEL`.

## Clean up

There is nothing to clean up. The container, its network and the
bundles end with the preview. To start over, start the preview again.

## Without Docker

```sh
cd apps/orchestrator
node --import tsx --test test/unit/preview-stack.test.ts test/unit/preview-runs-history.test.ts test/integration/preview-runs-history.test.ts
```

These run the label's detection, the model's answers, and the seed, and
hold the walk through the API. The last needs a PostgreSQL
([Tests](development.md#tests)). They do not run the Compose file or
the browser.
