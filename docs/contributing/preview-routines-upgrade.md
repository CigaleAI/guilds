# Preview the routines rename upgrade

The agent's routine tools are named `routines_*`. Builds up to commit
`04fd976d` named them `schedule_*`, and a Studio access request
recorded by such a build stays valid after the upgrade
([Studio proposals](../concepts/studio-proposals.md)). A preview
([CI](development.md#ci)) runs one build on a new database, so it holds
no such request. This fixture adds three, recorded by `04fd976d`
itself, so a tester can approve one in the browser.

The fixture is `scripts/preview/routines-upgrade/`. It is not in the
orchestrator image or the product stack.

## Opt in

- **On a pull request**: add the label `preview-routines-upgrade`, then
  the label `preview`. The label is read when a preview starts. On a
  running preview it takes effect at the next push, or when `preview`
  is removed and added again.
- **Locally**: `PREVIEW_ROUTINES_UPGRADE=1 make preview`, with the
  variables a preview needs.

With any other value, or none, the preview has none of this. When the
model provider refuses the preview's key, the organisation has no
default model for the agents, and the fixture is left out with a line
in the log.

## What it holds

There are three independent bundles. Each tester uses their own and
leaves the others alone: approving a request answers it for everyone.

| Tester | Guild | Agent the request is about | Peer agent |
| --- | --- | --- | --- |
| `dev` | `test-upgrade-dev` | `test-upgrade-dev` | `test-upgrade-dev-peer` |
| `lead` | `test-upgrade-lead` | `test-upgrade-lead` | `test-upgrade-lead-peer` |
| `emmanuel` | `test-upgrade-emmanuel` | `test-upgrade-emmanuel` | `test-upgrade-emmanuel-peer` |

In each bundle:

- The guild turns routine deletion off.
- The peer agent has it on. Studio's **Tools** lists a tool only while
  an agent of the guild is offered it.
- One Studio session, owned by the operator, holds one open request: to
  turn routine deletion on for the first agent. It is stored under the
  tool's earlier name, `schedule_delete`.

The seed writes all three bundles or none. Before it commits, it reads
each request as Studio does. When Studio would show one as stale, or a
bundle is already there, the seed fails, and the preview with it.

## Walk

1. Open **Studio** and choose the session of your own guild.
2. Open **Tools**, choose **Native**, and search for `routines`.
   `routines_delete` is listed once, tagged "needs approval", and
   offered to the peer agent alone. No tool is named `schedule_*`.
3. On the request's card in the coach's chat, choose **Apply edit**.
4. Reload the page and list the tools again. `routines_delete` is
   listed once, is offered to both agents, and has no tag.

The agent's own **Tools** page shows the same tool under **Native
tools**, in the group **Routines**: off before step 3, on after it.

Do not change the agents' tools or names, or the organisation's tools
and connector logins, before you approve. A request whose live access
has changed is stale and can only be declined. A request is approved
once; start the preview again for a new one.

Once a request is answered, Studio tells the coach, and the coach's
reply fails without calling a provider. The error "The coach stopped",
with the text `model must be {provider}/{model}`, is expected. The
request stays applied and the session stays open.

Each bundle's session runs its coach on `preview-offline/none`, a model
of no provider. A turn resolves its model's credentials
(`ConversationRunner.complete` in
`apps/orchestrator/src/conversation/runner.ts`) before it opens any
connection, and `requireProvider` in
`apps/orchestrator/src/llm/credentials.ts` refuses that model there.
This holds for the three seeded sessions alone: a session you open
yourself, or a run of an agent, calls the preview's provider.

## Capture the requests again

`proposals.json` holds what the `04fd976d` build returned, verbatim.
Capture it again after a change to the names, ids or access of a
bundle. The header of `scripts/preview/routines-upgrade/capture.mts`
gives the commands and says what a request's hashes depend on.

## Limits

- The requests bind the list of native tools and their order. On a
  build that adds, removes or reorders one, they are stale, and the
  seed refuses.
- The fixture serves the upgrade from builds up to `04fd976d`. Remove
  it, its label and this page once no such build is left to upgrade.

`apps/orchestrator/test/integration/preview-routines-upgrade.test.ts`
runs the seed as the preview does and walks the API behind these
steps. It does not cover Compose or the browser.
