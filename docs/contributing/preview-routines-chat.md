# Preview a chat that manages routines

An agent creates, lists and deletes its own
[routines](../concepts/routines.md) when it is asked in chat. A preview
([CI](development.md#ci)) can carry agents that do so on a scripted
model, so a tester can walk it in the browser with no call to a model
provider.

The model is a server in one container, `routines-chat`
(`scripts/preview/routines-chat/`). It belongs to the preview and goes
with it. It is not in the orchestrator image or the product stack,
publishes no port, and has no route to the internet. The orchestrator
calls it as it calls any local endpoint, and runs the tools it asks for
as in any other chat.

## Opt in

- **On a pull request**: add the label `preview-routines-chat`, then
  the label `preview`. The label is read when a preview starts. On a
  running preview it takes effect at the next push, or when `preview`
  is removed and added again.
- **Locally**: `PREVIEW_ROUTINES_CHAT=1 make preview`, with the
  variables a preview needs.

With any other value, or none, the preview has no such container,
network, or seed. When the orchestrator refuses the scripted model, the
fixture is left out with a line in the log.

Use one label that sets the organisation's **Local endpoint** provider
per preview. This label cannot be combined with another one that sets
it: with `preview-fake-mcp`, `preview-instances-hold`, or
`preview-runs-history`, the preview is refused before anything starts.

## What it holds

The organisation's **Local endpoint** provider is the scripted model,
`local/test-scripted`. The organisation's default model stays the
preview's own.

There is one bundle for each tester. Use only your own.

| Tester | Guild | Agent | Routine it starts with |
| --- | --- | --- | --- |
| `dev` | `test-chat-dev` | `test-chat-dev` | `test-keep-dev` |
| `lead` | `test-chat-lead` | `test-chat-lead` | `test-keep-lead` |
| `emmanuel` | `test-chat-emmanuel` | `test-chat-emmanuel` | `test-keep-emmanuel` |

- `routines_create_cron`, `routines_list` and `routines_delete` are
  turned on for the agent itself.
- The routine it starts with fires once a year, about six months after
  the preview starts.
- A routine has no name field. The names here are the routines'
  descriptions, which is what the **Routine** tab shows.

The seed refuses a preview that already has one of these guilds.

## How the model answers

The answer follows from the request alone.

| The last message | The answer |
| --- | --- |
| Yours, with the word `create` and a name that starts with `test-` | Calls `routines_create_cron`: that name, every hour, UTC |
| Yours, with the word `delete` and such a name | Calls `routines_list` |
| The list, after you asked to delete | Calls `routines_delete` with the id of the first routine of that name, or says there is none |
| Any other tool result | `scripted-model: the tool returned: …`, with the first 300 characters of the result |
| Anything else, or both words at once | Says which words it understands |

A name is in lower case. A tool the run does not offer is never called:
the model says which one it is missing.

## Walk

### Create then delete

1. Open the guild `test-chat-<tester>`, then its agent
   `test-chat-<tester>`. The **Chat** tab opens.
2. Send `create test-hourly every hour UTC`. The first message starts
   the agent's machine, which takes a moment. The reply starts with
   `scripted-model: the tool returned: created sch_`.
3. Open the **Routine** tab. It lists one `test-hourly`, and
   `test-keep-<tester>`.
4. Go back to **Chat** and send `delete test-hourly`. The reply starts
   with `scripted-model: the tool returned: deleted sch_`.
5. Open **Routine** again. `test-hourly` is gone, and
   `test-keep-<tester>` is still there.

Send the first message once: each one creates another `test-hourly`, and
a delete removes one of them.

While `test-hourly` exists, it wakes the agent at minute 0 of each
hour. That run is in the agent's History, and its reply says which
words the model understands.

## Limits

- A chat needs the agent's machine. A preview whose runtime image could
  not be pulled has the agents and their routines, and no chat.
- The scripted model shows that the tools and the app work. It does not
  show that a real model picks the right tool.
- The preview's other agents stay on the provider of `PREVIEW_MODEL`.

## Clean up

There is nothing to clean up. The container, its network and the
bundles end with the preview. To start over, start the preview again.

## Without Docker

```sh
cd apps/orchestrator
node --import tsx --test test/unit/preview-stack.test.ts test/unit/preview-routines-chat.test.ts test/integration/preview-routines-chat.test.ts
```

These run the label's detection, the model's answers, and the seed, and
hold the walk's chat through the API. The last needs a PostgreSQL
([Tests](development.md#tests)). They do not cover the Compose file or
the browser.
