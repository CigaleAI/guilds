# Preview an agent with two busy instances

An agent with two [instances](../concepts/agents.md) works on two
things at once, and a group chat mention waits while both are busy. A
preview ([CI](development.md#ci)) can carry agents on a scripted model
whose runs stay busy until a tester releases them, so a tester can walk
this in the browser with no call to a model provider.

The model is a server in one container, `instances-hold`
(`scripts/preview/instances-hold/`). It belongs to the preview and goes
with it. It is not in the orchestrator image or the product stack,
publishes no port, and has no route to the internet. The orchestrator
calls it as it calls any local endpoint, and runs the tools it asks for
as in any other run.

## Opt in

- **On a pull request**: add the label `preview-instances-hold`, then
  the label `preview`. The label is read when a preview starts. On a
  running preview it takes effect at the next push, or when `preview`
  is removed and added again.
- **Locally**: `PREVIEW_INSTANCES_HOLD=1 make preview`, with the
  variables a preview needs.

With any other value, or none, the preview has no such container,
network, or seed. When the orchestrator refuses the scripted model, the
fixture is left out with a line in the log.

Use one label that sets the organisation's **Local endpoint** provider
per preview. A preview with this label and
[`preview-fake-coach`](preview-fake-coach.md),
[`preview-fake-mcp`](preview-fake-mcp.md), or
[`preview-runs-history`](preview-runs-history.md) is refused before
anything starts. [`preview-stale-mcp`](preview-stale-mcp.md) can be
added to this label.

## What it holds

The organisation's **Local endpoint** provider is the scripted model,
with one model id for each tester. The organisation's default model
stays the preview's own.

There is one bundle for each tester. Use only your own.

| Tester | Guild | Agent with two instances | Agent that releases | Model of both |
| --- | --- | --- | --- | --- |
| `dev` | `test-inst-dev` | `test-inst-dev` | `test-free-dev` | `local/test-hold-dev` |
| `lead` | `test-inst-lead` | `test-inst-lead` | `test-free-lead` | `local/test-hold-lead` |
| `emmanuel` | `test-inst-emmanuel` | `test-inst-emmanuel` | `test-free-emmanuel` | `local/test-hold-emmanuel` |

A release reaches only the runs held on the same model id, so no tester
releases another's.

The seed refuses a preview that already has one of these guilds.

## How the model answers

The answer follows from the request, and from the requests the server
holds at that moment.

| The last message | The answer |
| --- | --- |
| Yours, with `hold` and a name that starts with `test-` | Nothing until that name is released, then `scripted-model: released test-…`. After 15 minutes, `scripted-model: test-… was never released` |
| Yours, with `release` and such a name | Releases every run held under that name: `scripted-model: released test-… (1 held)`, or `scripted-model: nothing is held as test-…` |
| The group chat's, when it wakes an agent | Calls `group_post` once with `scripted-model: read …`: the `test-` words of the messages the agent has not read, in order |
| A tool result | `scripted-model: the tool returned: …`, with the first 300 characters of the result |
| Anything else, or several holds or releases at once | Says which words it understands |

A name is in lower case. An agent's name after an `@` is not one of the
words. A run that is not offered `group_post` says so.

## Walk

Finish within 15 minutes of the first message: a hold ends then.

### Start a new Chat while #1 is working

1. Open the guild `test-inst-<tester>`, then its agent
   `test-inst-<tester>`. The **Chat** tab opens.
2. Send `hold test-a`. The first message starts the agent's machine,
   which takes a moment. The session stays working, on instance #1.
3. Click **New session** and send `hold test-b`. No instance is asked
   for. The session stays working, its title ends in ` · #2`, and the
   agent's header reads `2 of 2 running`.

### Both instances busy

1. Open the guild's **Group chat**. Post
   `@test-inst-<tester> test-ping-1`, then
   `@test-inst-<tester> test-ping-2`. Nothing answers while both
   instances work.
2. Open the agent `test-free-<tester>` and send `release test-b` in its
   **Chat**. It replies `scripted-model: released test-b (1 held)`.
3. Open `test-inst-<tester>` again. The session on #2 has the reply
   `scripted-model: released test-b`.
4. Open its **History**. There is one new `Group chat · #2`. The session
   on #1 is still working.
5. Open **Group chat**. The agent posted once:
   `scripted-model: read test-ping-1, test-ping-2`.

### Mention during direct work

1. With #1 still held and #2 free, post
   `@test-inst-<tester> test-ping-3` in **Group chat**.
2. The agent posts `scripted-model: read test-ping-3`, and its History
   has another `Group chat · #2`.

### Finish

Send `release test-a` to `test-free-<tester>`. The session on #1 gets
the reply `scripted-model: released test-a`.

## Limits

- A chat needs the agent's machine. A preview whose runtime image could
  not be pulled has the agents, and no chat.
- A hold ends after 15 minutes, when its run is stopped, or when the
  scripted model's container restarts.
- The orchestrator waits for a response to start for about three and a
  half minutes at these agents' settings, and drops a stream that is
  silent for five. A held stream starts at once and carries a comment
  every 15 seconds, which shows nowhere in the app.
- The request does not say which group chat messages are new. The model
  takes the ones in the run's State, the last 10, less the words the
  agent's own earlier posts read.
- The scripted model shows how runs are given to instances. It does not
  show what a real model does with a mention.
- The preview's other agents stay on the provider of `PREVIEW_MODEL`.

## Clean up

There is nothing to clean up. The container, its network and the
bundles end with the preview. To start over, start the preview again.

## Without Docker

```sh
cd apps/orchestrator
node --import tsx --test test/unit/preview-stack.test.ts test/unit/preview-instances-hold.test.ts test/integration/preview-instances-hold.test.ts
```

These run the label's detection, the model's answers and holds, and the
seed, and hold the walk through the API. The last needs a PostgreSQL
([Tests](development.md#tests)). They do not cover the Compose file or
the browser.
