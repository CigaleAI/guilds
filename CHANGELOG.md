# Changelog

Each entry is a version. It says whether the version is breaking,
gives the steps to upgrade a box to it, and lists what changed. What
each digit means, and how an entry is written, is in
[Contributing](docs/CONTRIBUTING.md#versions). The commands every
upgrade runs are in [Maintain](docs/operations/maintain.md#update).

## Unreleased

**Breaking.** Each [instance](docs/concepts/agents.md#instances) of an
agent runs in a container of its own. A
[machine](docs/concepts/machines.md) is the pool of CPU and memory its
instances' containers share, and keeps its name, size, tier, plan caps
and planned load. The agents of one machine shared one container, where
each could read the others' files, tokens and browser sessions
([SEC-24](docs/architecture/security-register.md#sec-24--agents-on-one-machine-can-read-each-others-homes-tokens-and-sessions)).

**Upgrade.** Before it:

1. Check that the host has cgroup v2: `docker info --format
   '{{.CgroupVersion}}'` prints `2`. Every container is created in a
   resource pool, which needs it. On another host `./setup.sh` refuses to
   go on, and no instance starts.
2. Let every change of an agent's machine finish. A migration refuses to
   run while one is under way, and changes nothing.
3. When the box's firewall rules name `docker0`, set
   `SANDBOX_NETWORK=bridge` in `.env`, or change the rules: the paragraph on
   the sandboxes' network below says how.
4. When a guild's agents rely on the platform's branch and pull request
   convention, write it into their Prompts: the paragraph on the platform
   Guidelines below says how.
5. Stop every orchestrator on the host. This version and the one before
   are not run against one host at the same time.
6. [Back up](docs/operations/maintain.md#back-up). Migrations `0042` to
   `0046` cannot be undone, and the version before does not run on the
   database they leave.

Then run the [update commands](docs/operations/maintain.md#update).
`./setup.sh` builds both images this version needs, the sandbox server's
and the agents'. A box whose `SANDBOX_IMAGE` names another image rebuilds
that one from this version's `runtime/`.

The first start migrates the database. Migrations `0042` and `0043`
record the machine each home is stored under, and drop `agent_moves`,
`agent_instances.machine_slot` and `machines.workspace_mib`; no home is
moved. Migration `0045` adds the `install` table, which names this
install: every container carries the name, and an orchestrator acts on its
own install's alone, in resource pools of its own, so several installs can
share a Docker engine. The orchestrator then removes every container of
the version before, which ends what still runs in them, and does not start
while one stays. Each instance's next work starts its own.

A copy of the database started on the same engine needs a name of its own
([The install](docs/concepts/machines.md#the-install)).

What changes for operators:

- An instance's container stops 5 minutes after its own last work, its
  browser and terminal with it, whatever other agents on the machine
  do. **Stop**, beside each running instance in **Settings › Machine**,
  stops it at once; its home stays. Chrome is closed before a container
  goes, so it saves its logins.
- An instance has a ceiling of 1 CPU and 2 GiB, 2 CPUs and 4 GiB on a
  subscription, never above its machine's size.
- An agent can change machine while it works. Each instance moves at its
  next start, and no home is copied or renamed.
- A change of an agent's browser, its language or its subscription, of
  the machine's size, or of `SANDBOX_IMAGE` replaces a container once its
  instance is idle, its open terminal with it.
- A machine is made smaller only with nothing running on it: saving fewer
  CPUs or less memory stops its idle instances first, and is refused while
  one generates. A change refused for its name, size or placement stops
  none
  ([Resizing](docs/concepts/machines.md#resizing)).
- A machine that stores the home of an agent that changed machine cannot
  be deleted before that agent. It takes no agent from a user who cannot
  see that agent's guild, as when the agent was on it.
- A home counts against the disk cap of the machine that stores it, also
  once its agent runs on another machine. An agent's **Disk** settings and
  its **Usage** tab show that machine.
- A home is measured when a **CLI** or **Browser** tab on it closes and
  before its instance stops, as well as after a generation, so space freed
  in one agent's home counts at once for the others the machine stores. Of
  measures that overlap, the one begun last counts.
- Every instance has the same ports for its own servers, `20000` to
  `20099`, `PORT` being `20000`. A command that names a port of another
  block stops matching `PORT`; use the variable.
- A machine holds as many instances as the plan allows; the cap of 32 is
  gone.

**Breaking for API clients:**

| Before | Now |
| --- | --- |
| `slots` of an agent in `GET /api/orgs/:id/machines` | `instances`, their number |
| `hidden_slots` there | `hidden_instances` |
| `machine` in `GET /api/agents/:id/usage`, the machine the agent is on | the machine that stores its home, `home_machine_id` of the agent |
| An instance's state `moving` | gone; an instance has `runtime`, what is known of its container: `stopped`, `starting`, `running`, `stopping` or `unknown` |
| `agents` and `hidden_agents` of a machine count the agents on it | those with a home or a container left on it too; `tie` says which, and `instances` is 0 for them |
| 409 when an agent that changes machine generates | the change is accepted |
| `PATCH /api/orgs/:id/machines/:machine_id` with a smaller size is accepted while an instance generates | 409 while one does, and 503 when a container on the machine does not stop or its host cannot be read |

`POST /api/agents/:agent_id/instances/:instance_id/stop` stops an
instance: 204, 404 for one the agent does not have, 409 while it
generates, and 503 when its container stays, for a repeat to finish.

**Breaking for extensions** that supply a sandbox provider
([Extension points](docs/architecture/extension-points.md)):

- `ensure(spec, creation)` takes a `RuntimeSpec` and returns
  `{ sandbox, creation, machineId }`. Its `creation` is one no container
  had, and it makes one container of it at most. A start that uses the
  instance's running container again calls `fits` and `connectRunning`,
  and not `ensure`. `connectRunning` and `destroy` take a `RuntimeKey`.
  `connectRunning` returns the same three, those of the container it is
  connected to, or null, and `destroy` returns once the container is gone.
  `fits`, `listContainers`, `listInstanceContainers` and
  `removeContainer` are new. A provider says which
  machines it could not read (`unreadMachines`), and answers for an
  instance whose host is gone for good as for a stopped one. Core lists
  every container once a pass, and neither a pass nor startup waits on a
  machine that was not read. That listing may miss a container: core
  takes one for gone only on `listInstanceContainers`.
  `removeContainer` returns `removed`, or `replaced` when another
  container has the listed one's sandbox id by then, which it leaves
  alone.
- `sandboxes()` is given `installId`, which every `RunSandboxes` takes.
- `stopBrowser`, `purgeAgent`, `listRunningMachineIds` and
  `destroyAgentSandboxes` are gone, and so is an `AgentSeat`'s `slot`.
- `MachineWorkspace` loses `move` and `hasHome`.
- `MachineSpec` and `machineSpec` are exported from
  `@guildsrun/orchestrator/sandbox/runtime.js`.
- Core creates every container in a resource pool, so the sandbox server
  is the one this project builds.

**Breaking for a box whose firewall rules name `docker0`, and for
extensions with such rules.** Agents' containers run on a Docker
network of their own, `guilds_sandboxes`, where they cannot connect to
each other's addresses. They ran on Docker's default bridge, `docker0`,
where they could
([SEC-113](docs/architecture/security-register.md#sec-113--a-sandbox-can-drive-the-browsers-of-another-sandbox-on-its-bridge)).
The MCP listener's address does not change, and neither does stored
data. `docker compose up` creates the network and starts the sandbox
server on it. A rule that matches `docker0` no longer matches a
sandbox: before upgrading, set `SANDBOX_NETWORK=bridge` in `.env`, which
keeps sandboxes on the default bridge, and remove it once the rules
match the new network too. On a Linux box whose firewall accepts the
MCP port from `docker0` alone, accept it from the subnet
`docker network inspect guilds_sandboxes` shows. The upgrade leaves no
sandbox on the default bridge, since its first start removes them all. A
later change of `SANDBOX_NETWORK` moves an instance when its container is
next created
([Maintain](docs/operations/maintain.md#move-running-instances-to-another-network)).

**Breaking.** An agent's Task is its **Prompt**: in the app, the API,
the database, recipes, the Studio coach's tools, and the system prompt,
whose section is `<agent_prompt>` ([Prompt](docs/concepts/prompt.md)). A
recipe holds the guild's description in `guild.description`, and a recipe
document is `version: 3`
([Recipe format](docs/concepts/recipe-format.md)). No earlier name is
kept as an alias.

| Before | Now |
| --- | --- |
| `GET` and `PUT /api/agents/:agent_id/notes/task.md`, and the display path `org/<org_id>/agents/<agent_id>/task.md` | `…/notes/prompt.md`, `…/agents/<agent_id>/prompt.md` |
| System prompt section `<task>`; an embedded note's element may not be named `task` | `<agent_prompt>`; `agent_prompt` |
| `agents.task`, `task_version`, `task_hash`, `task_updated_at`; the table `task_revisions` | `agents.prompt`, `prompt_version`, `prompt_hash`, `prompt_updated_at`; `prompt_revisions` |
| `runs.task_prompt_hash`, and the `task_prompt_hash` filter and field of the runs API and of `studio_list_runs` | `agent_prompt_hash` |
| `file_changes.task_agent_id` | `file_changes.prompt_agent_id` |
| `task_source` in a run's metadata and its system message's | `prompt_source` |
| Every other `task` field of the API's JSON, such as `task_version`, `task_excerpt`, `task_match`, `empty_task`, a Studio inspector's `task`, and the reference kind `task` | the same name with `prompt` |
| Coach tools `studio_create_task_draft`, `studio_list_task_revisions`; the `studio_get_agent_context` section `task` | `studio_create_prompt_draft`, `studio_list_prompt_revisions`; `prompt` |
| Studio draft kind `agent_task`, evidence kind `task_revision`, widget `studio_task_draft` | `agent_prompt`, `prompt_revision`, `studio_prompt_draft` |
| Recipe `version: 2`, `roles[].task`, `guild.objective` | `version: 3`, `roles[].prompt`, `guild.description` |
| Recipe findings `task.empty`, `task.derived`, `task.embed`, `task.note_path`, at `roles.<role>.task` | `prompt.empty`, `prompt.derived`, `prompt.embed`, `prompt.note_path`, at `roles.<role>.prompt` |
| The new agent's template `task.md` in `TEMPLATES_ROOT` | `prompt.md` |

**Upgrade.** [Back up](docs/operations/maintain.md#back-up) first:
migration `0048` cannot be undone, and the version before does not run on
the database it leaves. It renames the columns, the table, and their
indexes and constraints, and rewrites the data that named them: the
display path of each Prompt change, `prompt_source` in runs and their
system messages, stored recipes (to version 3), stored apply previews,
and stored Studio drafts and sessions. The text of stored messages is
not rewritten: a run created earlier keeps `<task>` in its system
message, and its transcript shows it. At its start the orchestrator
renames each agent's `task.md` under `NOTES_ROOT` to `prompt.md`.

- A box with its own `TEMPLATES_ROOT` renames its `task.md` to
  `prompt.md`; without it a new agent with no focus starts from the
  one-line default Prompt.
- A recipe file kept outside the box is refused with `unsupported recipe
  version 2; this build reads guilds.recipe version 3` until it says
  `version: 3` and names `roles[].prompt` and `guild.description`.
- An API client reads and sends the new names.

**Breaking for extensions.** The exports that named an agent's Task name
its Prompt, such as `PromptEditor` of `@guildsrun/ui` and the
orchestrator's `PROMPT_FILE`, and an extension's SQL reads the columns
above.

**Breaking.** The byte cap on a tool result is the
[tool result limit](docs/tools-and-connectors/tools-in-a-run.md#the-tool-result-limit)
of the agent's organisation, 64 KB until it sets a higher one, with a
limit of its own for any native tool, connector, or connector tool the
organisation names. Its owners and admins set them, with
`tool_result_max_bytes` on `PATCH /api/orgs/:org_id` and the routes
under `/api/orgs/:org_id/tool-result-limits`, and each change is
recorded in the configuration change log under the target kind
`tool_result_limit`. A generation reads the limits when it starts. The
`TOOL_RESULT_MAX_BYTES` environment variable is removed and no longer
read. A cut result ends on a whole character and is at or under its cap
with its `[truncated]` marker, and each tool message's metadata records
the cap as `max_bytes`. In the app, **Settings › General** holds the
organisation's **Tool result limit (KB)**, **Settings › Tools** shows
on each tool and connector the limit it runs under with **Set limit**
and **Use default**, and a cut result in a transcript says the limit it
was cut at and its size before the cut.

**Upgrade.** Migration `0049` adds `orgs.tool_result_max_bytes` and the
table `org_tool_result_limits`, and every organisation starts at 65536.
A box that set `TOOL_RESULT_MAX_BYTES` to another value removes it from
its Compose file or `.env`, and sets each organisation's limit after the
upgrade. A limit goes up from 64 KB and never under it; a connector's
and a connector tool's go down to 4 KB; none passes 256 KB.

**Breaking for extensions.** `toolResultMaxBytes` leaves `AppConfig`
and the toolbox, `OrgRow` holds `tool_result_max_bytes`, and a `ToolRun`
holds `result_caps`. `updateOrgSettings` takes its services, the
membership, the patch, and the actor. The organisation policy's limits
gain `maxToolResultBytes`, the highest limit an organisation sets: 256 KB
when a policy leaves it out, and never above it.

**Breaking.** A guild tracks a piece of work as an
[objective](docs/concepts/objectives.md): a title and a summary, a
brief that says what is asked for, a versioned spec, a state and what
it waits on, the agent in charge and the operator, links, and an
activity entry for every change. Agents read and write objectives with
seven native tools, on from the platform seed: `objective_create`,
`objective_list`, `objective_get`, `objective_brief_write`,
`objective_spec_write`, `objective_update`, and `objective_note`.
Whoever sees the guild reads and writes them over the routes under
`/api/guilds/:id/objectives`; opening one there posts its brief to the
chat, tagged to the agent in charge. A chat message mentions one
objective: `group_post` and `POST /api/guilds/:id/group-chat/messages`
take `objective_id`, a reply takes its parent's, and a request keeps
the objective of its question. An objective blocked on a request
returns to its earlier state when the request is answered or
withdrawn. A run that offers `objective_get` reads the guild's active
objectives in State (`objectives`) and a part on them in its
Guidelines, and a group run whose messages are linked to objectives
starts with them in an `<objectives>` section of its system prompt. An
objective tool's result is cut at 256 KB whatever the
[tool result limit](docs/tools-and-connectors/tools-in-a-run.md#the-tool-result-limit),
and takes no limit of its own: `GET /api/orgs/:org_id/tool-result-limits`
lists those tools under `fixed`. Each change publishes
`guild.objectives.changed` on the guild's stream. What is new in the
API:

| Where | New |
| --- | --- |
| A group message | `objective_id` |
| A request, in a guild's list and in the Inbox | `objective_id`, `objective_title` |
| A run's metadata | `objective_context` |
| Routes | those under `/api/guilds/:id/objectives`, and `GET /api/runs/:id/objectives` |

`objective` is a reserved connector tool prefix, the seven tool names
are reserved script names, and `objectives` and `objective` are names
an embedded note's element does not take. `objectives` is a State key
core fills, so a connector's State hook cannot use it.

**New.** A guild's objectives are read and written in the app
([In the app](docs/concepts/objectives.md#in-the-app)). The guild has
an **Objectives** tab at `/guilds/<id>/objectives`, with the count of
active objectives on its label, filters by state held in the address,
and **New objective**. An objective opens at
`/guilds/<id>/objectives/<objective id>`: its header, its brief with
who wrote each entry, its spec in the Prompt editor with its versions
and a banner when it was written during an edit, one timeline of its
activity and its linked messages, and its linked runs. Every part
shows its size against its limit. Beside the group chat, an
**Objectives** panel lists the active objectives and collapses per
guild. A linked message shows a chip that opens its objective, `#` in
the composer lists the active objectives and links the message to the
one picked, a reply shows the objective it takes and can drop it, and
a request names the objective of its question above the chat and in
the Inbox. A run's transcript shows a chip for each objective the run
is linked to, and its System tab the `<objectives>` section. In
`@guildsrun/ui`, `PromptSection` gains `objectives`, and `Composer`
takes `references`, `onReference`, and `referencesLabel` for a `#`
menu.

**Upgrade.** Migration `0050` adds the tables `objectives`,
`objective_brief_entries`, `objective_spec_revisions`,
`objective_activity`, and `objective_runs`,
and the columns `group_messages.objective_id` and
`operator_requests.objective_id`. It stops, and changes nothing, while
a connector's tool prefix is `objective` or a script is named as one
of the seven tools, and names each holder: start the version before,
rename them, then upgrade. At its start the orchestrator seeds the
seven tools' platform bindings, on. Every agent then offers the
objective tools from its next run, unless a binding of its
organisation, its guild, or its own turns one off
([Access](docs/concepts/access.md#bindings-for-tools)); a recipe turns
one on or off for a role in `native_tools`.

**Breaking for extensions.** `composeSystemPrompt` takes the
connectors' guidance as `{ guidance }`, with the `<objectives>`
section beside it. `GroupChat.postUser`, `postUserInterruption`, and
`postFromRun` take the post as one value. `GenerationLoop` holds
`objectives`, and a `ToolRun`'s services `objectives`. An extension's
SQL that inserts into `group_messages` or `operator_requests` may
leave `objective_id` out.

**Added.** An agent asks one operator for an answer its work needs:
`group_post` takes `request_answer_from`, the operator's name, and the
post becomes a [request](docs/concepts/group-chat.md#requests) that
stays open until that operator answers it or a guild admin withdraws
it. The operator finds it in the [Inbox](docs/concepts/inbox.md) and
pinned above the guild's chat, and answers from either; the answer is
their own post, linked to the question, and wakes the agent that asked.
Reading the chat does not close a request, and clearing the chat keeps
the open ones. A guild admin assigns a request to another operator, and
one whose operator left the roster waits for that. Migration 0047 adds
`operator_requests` and two columns of `group_messages`. The routes are
`GET /api/guilds/:id/requests`, `POST …/requests/:request_id/answer`,
`POST …/requests/:request_id/withdraw` and
`PUT …/requests/:request_id/recipient`; the guild's stream sends
`group.request.changed`, and a group message carries `request_id` and
`answer_to_request_id`.

**Changed.** A tag in a group chat message lists nothing in the Inbox.
The Inbox holds requests and issues, its **Tags** filter is
**Requests**, **Mark tags as read** is gone, and a guild's blue count is
its requests awaiting the operator's answer. The platform Guidelines and
`group_post` tell an agent to ask an operator with `request_answer_from`
and not with a tag.

**Breaking for API clients.** `GET /api/notifications` returns
`requests` where it returned `mentions`, and
`POST /api/notifications/read` is removed.

**Added.** A process of an agent that the kernel stopped for memory is
shown on its run, which says whether the instance reached its own ceiling
or its machine reached its limit
([When memory runs out](docs/concepts/machines.md#when-memory-runs-out)).
The run error is `memory.full`, or `harness.out_of_memory` when the
process was the coding harness of a subscription agent. The instance's
next work starts a new container. The kernel ends an agent's processes
before the container's command daemon, so the orchestrator still reaches
the container and can tell why. A container with none of them left to end
stops, and is replaced the same way
([Which process is ended](docs/architecture/orchestrator.md#which-process-is-ended)).
Migration `0044` adds
`instance_runtimes.memory_kills`, and `0046` adds
`instance_runtimes.retired`, which marks a container that is not used
again.

**Fixed.** A subscription agent's harness that was not seen to stop, as
one a restart cut off on a host that does not answer, shares its home
with no later turn: its container is replaced before the instance's next
one. A turn whose start fails has its harness stopped too, since it may
have started all the same ([The container](docs/concepts/machines.md#the-container)).

**Fixed.** An agent is not placed on a machine beside an agent of a guild
the caller cannot see when the two are placed at the same time
([SEC-26](docs/architecture/security-register.md#sec-26--a-member-could-place-an-agent-beside-a-private-guilds-agents)).
The request is a 403, as when the other was there before.

**Fixed.** An empty line in a command's output reaches the agent as one
line. It arrived as two.

**Fixed.** The diff of a turn that ran on an agent's second instance is
read from that instance's home, where the turn worked. It was looked up
in the primary's home and not found. A run whose instance was removed
answers 409 `this run's instance was removed`.

**Fixed.** A generation on a second instance makes that instance's home
when it is missing, not the primary's, and the platform's own commands
for the run start in that home.

**Fixed.** At startup, a subscription turn a restart cut off on an agent's
second instance is read, and its harness stopped, in that instance's
container. The primary's was looked at, where the turn never ran.

**Breaking for extensions.** The calls of a `MachineWorkspace`, and of
the `MountedWorkspace` that implements it, take an `InstanceId` where
they took a string: `prepare`, `files`, `remove` and `copyBetween`. An extension that calls them with an id it received as
text converts it with `asInstanceId`. A provider whose own methods take
a string needs no change.

**Changed.** An agent's and a machine's `max_workspace_mib`, and a
guild's `max_agents`, `keep_tool_result_generations` and agent message
limit, are at most 2147483647. A larger one is a 422: the machine list or
the save failed on it. An agent that has a larger `max_workspace_mib`
stored runs as before, counts for 2147483647 in its machine's planned
disk, and takes a new config once the cap is lowered.

**Fixed.** The orchestrator reads every page of the sandbox server's
list of containers. On a box with more than 100, the containers past the
first page were missed when it looked for the ones it runs. One that a
removal moves to a page already read is listed too.

**Fixed.** A sandbox can no longer run commands in another one through
its command daemon
([SEC-112](docs/architecture/security-register.md#sec-112--a-sandbox-could-run-commands-in-another-sandbox-through-its-command-daemon)).
Each container's daemon requires a token of its own, which the
orchestrator derives from `OPENSANDBOX_API_KEY`, the install's id and the
instance's id.
After `OPENSANDBOX_API_KEY` changes, an instance's container is replaced
when its next work starts; its home stays. **Breaking for extensions** whose
sandbox provider calls a container's daemon or ports itself: send the
headers `novncTarget`, `cdpTarget` and `cliTarget` return.

**Changed.** The OpenSandbox server is built from its pinned commit with
`scripts/opensandbox-server.patch` applied, and its image tag names both.
The update commands build it and recreate the server. A create request
can set the sandbox's id, and a second create with that id is a 409. A
delete request can name the labels of the container it means, and is a
412 when another has the id. A create request can also name a resource
pool with its memory, CPU, and process limits, which cap the pool's
containers together, and is a 500 on a host without cgroup v2
([Resource pools](docs/architecture/deployment.md#resource-pools)). To
set them, the server runs a privileged container on the host
([SEC-114](docs/architecture/security-register.md#sec-114--the-sandbox-server-runs-a-privileged-container-on-the-host-to-set-a-pools-limits)).
Container port 8080 is no longer published. **Breaking for whoever builds or names the image
outside `./setup.sh`**, an extending repository included: copy the patch
beside `scripts/images.sh`, and take the name from
`scripts/images.sh opensandbox-image`.

**Changed.** The organisation policy's `maxAgents`, `maxBrowserAgents`
and `maxSubscriptionAgents` now count instances: an agent with three
instances counts three times. Adding an instance is refused with 409
`<source> limit reached: agents`, `browser-enabled agents` or
`subscription agents` at the cap a new agent would meet. Switching
**Browser** on, or moving an agent onto a subscription, takes one of
its cap for each of the agent's instances. A recipe's roles are counted
by their instances, against these caps and against
`maxAgentsPerMachine`. `assertCanEnableBrowser` and
`assertCanAddSubscriptionAgent` take the agent's number of instances.
A policy's `maxInstancesPerAgent` may be null, which allows 8, the
ceiling.
Nothing changes for a box that has one instance per agent.

**Fixed.** Adding an instance whose home can't be made no longer leaves
an instance that holds its ordinal until the next start. The failed add is discarded, and a repeat at the same ordinal
adds it. An instance left `provisioning` can be removed.

**Fixed.** An agent's **Chat** shows the final reply, or the failed tool
call, of a run that finishes quickly or whose live stream falls silent,
and stops showing it as running, without reloading the page.

**Changed.** Each agent now runs from an instance: migration 0040
adds an `agent_instances` table and makes every existing agent its own
primary instance, whose id is the agent id. That instance keeps the
agent's home, harness logins and disk size, and every run points
at it. Homes, runtime folders, git tokens and seats are keyed by
instance, and a run is refused if its instance isn't ready. Lists,
usage and the group cursor still show one agent. Nothing changes for
a box that has one instance per agent. A subscription agent's MCP
grant is held per instance, so two instances' turns call tools at once
under the agent's one path. A group interrupt cancels its deliveries by
run id, which `group.delivery.started` and `group.delivery.finished`
now carry as `run_id`. An agent's group post no longer moves its own
cursor; only the dispatcher does, so a tag sent while the agent posts
is still delivered. A group delivery starts on the first eligible free
instance while the agent's others generate, and waits only when none is
free. One refused because the plan's concurrent runs or the server's
generation limit are taken waits until a generation ends and gives its
slot back. `sweep:workspaces --apply` rechecks each folder's
owners under a database lock that new instances also take,
and keeps a folder that gained an owner after the plan. A run's
`memory_write` is refused over a Memory that changed since the run read
it, with the live text to merge, and takes an optional `base_version`;
the same check holds when Memory lives in a notes folder. The
**State › Memory** editor now refuses a save over a Memory written
since your edit began, keeps your text, and lets you load or overwrite the live one. Saving
the text Memory already holds no longer adds a version. A routine's
run now reserves the routine until it ends: a tick leaves its next
wake-up due, and **Trigger now** is 409 `the routine is already
running`. The ticker's run records the occurrence it is for
(`scheduled_for`) and advances the routine in the same transaction,
so a restart or a second process cannot run one occurrence twice.
Deleting an agent removes the homes of every one of its instances.
Deleting an agent sets `deleting_at` before
any home goes, so the agent takes no work. Boot finishes a
deletion that a restart cut off. `POST /api/agents/:agent_id/instances`
with `{ ordinal }` adds an instance at that ordinal, and returns 409 if
the ordinal is taken. `DELETE /api/agents/:agent_id/instances/:instance_id`
removes one instance; the primary can't be removed, and an instance with a
video job under way is refused. A removal completes the instance's active
runs, cancels their wake-ups (`instance_removed`), and pauses the routines
pinned to it. Its runs keep their ordinal and refuse **Resume** with
`this run's instance was removed`. The organisation policy's
`maxInstancesPerAgent` defaults to 1, and `maxAgentsPerMachine` now counts
instances. At startup, an instance left mid-add is discarded and a removal
left unfinished is completed.
`POST /api/agents/:agent_id/instances/:instance_id/logins` with
`{ source_instance_id, browser: true }` replaces that instance's browser
profile with a copy of another instance's. Both browsers stop first, and the
copy is staged and swapped in, so a failed copy leaves the profile as it was.
Files are copied at mode 600, links that leave the home are refused, and
Chrome's lock files are left out. An add with `copy_logins: true` copies the
primary's profile and reports `logins: "copied"` or `"failed"`. Harness logins
are not copied yet: each instance signs in on its own.
An instance's terminal and browser are served at
`/api/agents/:agent_id/instances/:instance_id/cli…` and `…/browser…`. The
agent's own paths still serve its primary. A path that names an instance
which is not the agent's or not `ready` returns 404. Removing an instance, or
deleting its agent, closes that instance's open terminal and browser sockets
with code 4404 `instance removed`, so a tab left open never reaches a later
instance at the same ordinal.
Adding, removing and copying logins into instances is limited to 10 requests
per minute per user on each of the three routes. A request over the limit
returns 429 with `Retry-After` and changes nothing.

**Added.** `GET /api/agents/:id/runs?view=summary` lists an agent's
runs without their `config_snapshot`. The app lists runs with it, so an
agent with many runs loads its sessions faster.

**Added.** A pull request's preview with the label
`preview-runs-history`, or `PREVIEW_RUNS_HISTORY=1 make preview`,
carries test agents with a history of finished runs on a scripted model
that calls no provider
([Preview an agent with a run history](docs/contributing/preview-runs-history.md)).

**Added.** In that preview, `fail test-a` and `slow fail test-a` make
the scripted model call a tool that fails, at once or after 20 seconds.

**Changed.** The platform Guidelines describe what an agent can do in
its writable repositories, and leave branch naming, pushes, pull
requests, review, and delivery to its Prompt. **Breaking for a guild that
relied on the earlier convention** of an `agent/<name>/<topic>` branch
and a pull request: before upgrading, put any required branch, pull
request, and review rules into its agents' Prompts and enable branch
protection on the git host. After upgrading, compare the prompt of a
fresh run, and revert to the prior build if guidance or access
boundaries regress
([SEC-85](docs/architecture/security-register.md#sec-85--guilds-that-relied-on-the-platforms-branch-and-pull-request-convention-lose-it)).

**Added.** An agent can work from several instances at once.
`MAX_INSTANCES_PER_AGENT` (default 1, at most 8) sets how many core's
policy allows; an extension's policy sets its own `maxInstancesPerAgent`.
A pull request's preview (`scripts/preview-stack.sh`) sets it to 2 in its
own `.env` and checks the agent `preview` has room for a second instance.
New work goes to the first instance that is ready, free and, for a
subscription agent, has a recorded harness login. If none has a login,
the first free one takes it and fails as a single instance would. A
failed login never disables the agent. A run opened without a message
goes to the ready instance with the fewest active runs.
`POST /api/agents/:agent_id/runs` takes an optional `instance_id`, and
`GET /api/agents/:agent_id/instances` lists each instance's ordinal,
state, logins, disk and whether it is generating, with `max_instances`.
A run's view carries `instance_id` and `instance_ordinal`. **Settings ›
Machine** lists the instances with **Add instance** (copying the first
instance's browser logins by default) and **Remove**. **CLI** and
**Browser** offer an instance picker, a new **Chat** session goes to the
first eligible free instance when its message is sent, a session's title
names its instance after the first, and the inspector header reads `2 of 3
generating`. A recipe role may set `instances` (1 to 8): capture writes it,
validation refuses more than the plan allows, and apply creates the
instances. Log lines about one instance carry `instance_id`.
A routine can be pinned to one instance: routine create and update take
`instance_id` (a `ready` instance of the agent, or null for Any), and a
routine's view carries `instance_id`, `instance_ordinal`, `paused_reason`
and `paused_instance_id`. A pinned routine waits for its instance while it
is busy, and **Trigger now** is then 409. A routine paused by its
instance's removal resumes only with an `instance_id` in the same request;
the routine form has an **Instance** select.
Removing an instance shows the routines it paused without a reload.

**Added.** An extension can import
`@guildsrun/orchestrator/lib/instance-ids.js`: the `AgentId` and
`InstanceId` types, and the functions that validate an id and give an
agent's primary instance
([Extension points](docs/architecture/extension-points.md#how-an-extending-repository-holds-core)).

**Fixed.** A machine's reserved disk counts an agent's disk cap once per
instance, each instance having its own home: `allocated_workspace_mib`
in `GET /api/orgs/:org/machines` and the **Reserved disk** meter count
every instance, as the planned load does. In an agent's settings, the
planned load and reserved disk count all its instances, whether it stays
on its machine or moves, and the safe **Max disk** is the unreserved room
shared among them.

**Fixed.** Removing an instance, deleting an agent or deleting a guild
no longer removes homes or rows when an instance fails to stop. The request returns 503 and the failure is logged. An instance
stays `removing` and an agent stays deleting, with their homes
kept. Repeating the request, or the next startup, retries
the stop, and only a stop that succeeds removes the homes and rows.
Deleting a guild stops every agent's instances before it removes any
home, so when one agent fails to stop, every agent of the guild keeps
its homes and rows. No guild deletion is recorded: the next startup
does not retry it, and the request must be repeated to delete the guild.

**Fixed.** [Maintain › Restore](docs/operations/maintain.md#restore)
loads a dump into a new, empty database next to the current one, with
`--exit-on-error --single-transaction`, and renames it into place only
when the restore succeeded. The orchestrator starts again only after
that switch. The current database is kept as
`agent_platform_before_restore` until the operator drops it, and the
steps to go back to it stop before the restart when the swap fails, such
as while an `agent_platform_failed_restore` is left over. Before, the
steps dropped the database before reading the dump, so a missing or
broken dump left an empty database the next start ran on, and restoring
with `pg_restore --clean` over a database a later migration changed
failed and left tables the next start could not migrate.

**Fixed.** Copying a browser profile between instances refuses an
absolute link, which would still point into the source's home, and a link
that leads out of the source's home through another link or that would
lead out of the destination's home where it lands; the destination is left
as it was. A source instance whose own profile a cut-off copy left aside
gets it back before it is read, so the copy no longer replaces the
destination's cookies with an empty profile.

**Fixed.** A browser profile copy treats a name starting with two dots,
like `..cache`, as a file of the profile rather than a step out of it: a
link to it is followed through the copy, so a valid one is kept on a fresh
instance and one to a file the copy skips is refused, not left dangling.

**Fixed.** A browser profile copy refuses a source whose profile is a
file or a link, even to a folder, instead of replacing the destination's
cookies with it, and a link ending in `/` or `/.` is kept only where it
ends on a folder in the destination's home, as it does in the source's.

**Fixed.** The Browser and CLI tabs read the instance they open after any
removal in progress ends, not before: a tab that waited on a removal no
longer starts the removed instance's terminal.

**Fixed.** A run on a second instance reads and writes its own home: its
file tools, `secret_store` and the files its connection tools save used
the primary's home, and a made video landed there too. A video is now
written to its run's instance once the download ends.

**Fixed.** A link a copied browser profile keeps is checked where it lands
once the copy is in place, not through the profile it replaces: a link out
of the profile and back into it by name is kept, even on an instance with
an empty profile, and a link only the replaced profile satisfies, or that
steps out of the destination's home on the way, refuses the copy.

**Fixed.** A browser profile copy cut off between its two renames no
longer loses the destination's own profile. Preparing that instance's home
for its next run now puts the profile left aside back before the browser
uses it, instead of making an empty one that the next copy, even a failing
one, kept while dropping the original.

**Fixed.** Runs started at the same time on an agent with several
instances take the next free instance instead of returning 409 `agent is
already generating`. A run with a message, a group delivery and a routine's
run now claim their instance before the run is prepared, and a routine is
reserved from that claim. A run pinned to an instance, by the API's
`instance_id` or its routine, still waits for that instance alone. A
preparation that fails frees the instance and the routine at once.

**Fixed.** An instance removed between the moment a run picks it and the
moment the run claims it no longer reports 404 `agent not found`. The lost
instance counts as busy: a run with a message gets 409, a group delivery
waits without moving its cursor, and a routine stays due for the next tick.
A missing or deleted agent is still 404.

**Fixed.** The **State › Memory** editor saves against the version your
edit started from, so a newer version read while you type is no longer
overwritten. A refused save keeps your draft and asks you to choose
**Load latest (discard my draft)** or **Overwrite with my draft**.

**Fixed.** The **CLI** and **Browser** tabs read **Live** only while their
socket is open. A closed socket shows **Disconnected**, with its reason when
the server gives one, and **Reconnect** opens the same instance again. A tab
whose instance was removed shows **Instance removed** and connects again only
to an instance you pick; it never falls back to the first instance, nor to a
new instance at the removed one's ordinal. The **Browser** tab, whose
close carries no reason, shows **Instance removed** too, as soon as the
instance is being removed.

**Fixed.** A removed instance is no longer offered in the **CLI** or
**Browser** tab's instance picker, nor among the instances the
**Instance removed** panel opens, even while the tab's list of instances
still holds it. A new instance at its ordinal is offered and opens only
once you pick it; a tab showing **Instance removed** offers an instance
added elsewhere within seconds.

**Fixed.** An agent whose runs all end while its inspector is open on a
tab other than **Chat**, such as runs cancelled from another client, reads
idle within seconds in the inspector header, the sidebar and the guild's
active count, instead of staying running until the page is reloaded.
It re-reads only the agent and the guild's agents, joining a slow read
rather than restarting it.

**Fixed.** A home that cannot be removed, such as one a process still
writes to, makes removing an instance, deleting an agent or deleting a
guild return 503 with its row kept, and a retry finishes it.

**Fixed.** A **Browser** or **CLI** view whose machine closes its
connection is closed with the machine's code when a server may send it,
else 1011, and the reason `upstream closed`; it closed with no code.

**Fixed.** Prompt Studio's effective prompt shows the repository
guidance, pull request tool, and State `repositories` that the agent's
next run gets, and none of them when the agent picks a repository it
can no longer use, since that run would not start
([SEC-86](docs/architecture/security-register.md#sec-86--studios-effective-prompt-shows-every-repository-variant-instead-of-the-agents)).

**Fixed.** A connector login's credential that is renewed during a call
no longer shows in what the call answers. Tool results and errors, for
operators, agents, and the coaches, are redacted of every credential
the call ran with, and a result whose credentials cannot be verified is
withheld without repeating the call. A failed State hook reads
`state hook failed` and a failed workspace search in the Builder reads
`search failed`, in place of the provider's message. The logs of failed
connector calls name the error's class, from a fixed list, its status,
and its login, and leave out its message and the name it gives itself. A
credential that JSON escapes, such as one with a quote or a line break,
is redacted from results, State, and the Builder's search too. A
connector's error that is not JSON is redacted before it is shortened,
and is shown only for tool calls: connecting, checking, or listing a
login gives its status alone
([SEC-98](docs/architecture/security-register.md#sec-98--a-credential-renewed-during-a-connector-call-was-not-redacted-from-its-outcome),
[SEC-99](docs/architecture/security-register.md#sec-99--a-failed-connector-calls-raw-exception-was-logged),
[SEC-100](docs/architecture/security-register.md#sec-100--a-state-hooks-failure-text-entered-state-and-the-logs-and-its-value-kept-a-renewed-credential),
[SEC-101](docs/architecture/security-register.md#sec-101--the-builders-workspace-search-returned-unredacted-connector-output-and-errors)).

**Fixed.** An agent's page opens faster when a login with many tools
lists them again: the listing, and the Off switches of the tools that
start Off, are stored in a few database statements instead of several
for each tool. The two are stored together: when either cannot be, or
is stored only in part, the login keeps its previous tools and
switches and lists its tools again on its next use.

**Added.** **Settings › Usage** charts the last 30 UTC days of the
guilds you can see: tokens in and out, known spend, and failed runs,
each with its daily values as a table. `GET /api/usage/daily` returns
the same figures. Counting starts when the box takes this version;
earlier days read as unavailable.

**Added.** A **Koyeb** connector reads what runs on Koyeb with a
Koyeb API token: it lists services, shows a service's status with its
deployments and instances, and reads build and runtime logs.

**Fixed.** The Koyeb connector reads the build logs of a service:
it asks Koyeb for those of the service's latest deployment.

**Changed.** **Prompt map** is a guild tab after **State**, at
`/guilds/<id>/prompts`. Links to the old `…/state/prompts` address
open it.

**Fixed.** Completing a browser sign-in, such as Notion's, updates the
connector's card in place: it reads connected, or shows the settings
it still needs, without reloading the page.

**Fixed.** An agent's chat shows the final reply, with no partly
streamed copy below it, when a run ends while the page's live updates
are interrupted, such as behind a proxy that holds them back, without
reloading the page.

**Changed.** A guild's **Prompt map** tab connects agents and
their routines to shared notes and tables. Icons open in **Preview**.
Choose **Edit** to change Tasks, instructions and notes. Use the play
button to run a routine once.

**Changed.** Turning off a guild's automatic wake-ups still allows
manual runs from the prompt map and the routine tabs. Individually
paused routines stay paused.

**Added.** Routine instructions support note and table links. Each
wake-up resolves embeds using the agent's access.

**Changed.** An item of an `array` column holds at most 2,000
characters.

**Added.** A table is written as JSON: **New table** and a table's
**Columns** tab switch between **Form** and **JSON**, which holds the
name, the purpose, and the columns as one text over the same unsaved
changes. **Copy table as JSON** in a table's header copies that text.

**Added.** A record opened from a table's row steps to the records
either side with **Previous record** and **Next record**, and shows
its place in the view. The steps follow the view's search, filters,
and sort, and cross its pages.

**Changed.** In the record dialog, a text field is as tall as its
text.

**Added.** **Download prompts** in a Studio session's header saves
the guild as one Markdown file: each agent's Task, Memory, routines,
and scripts, then the notes, tables, and files of the guild's State.
The file holds only what the operator can open.

**Added.** An agent's avatar takes any colour. Next to the six
identity colours, the create dialog and agent Settings offer **Random
colour**, a colour outside them, and **Custom colour**, a colour
picker with an editable `#RRGGBB` field. The mascot is drawn in the
stored colour everywhere; the name and tints take the nearest identity
colour. An agent whose stored colour is outside the palette now shows
its mascot in that colour instead of the nearest identity colour.

**Added.** A guild's State has a **Prompt** tab: each agent's saved
Task, read-only, under its avatar and name, in roster order. The
name opens the agent's Prompt tab to edit it.

**Changed.** A note or a file an agent creates starts with two rows:
the agent at `write` and its guild at `read`. Every agent of the
guild finds and fetches it; another guild reaches it once an operator
gives that guild a row. Notes and files that already exist keep their
access lists.

**Changed.** The Tables tab of a guild's or an agent's State shows
each table it reaches as one link to the table, with its scope,
purpose, record count, and Read or Read & write, in place of its
columns.

**Fixed.** A selected note or file row hovered in State kept its
light text on a light fill. It keeps its plum fill.

**Fixed.** A connector whose authorization server's issuer has a path,
such as Atlassian's `https://mcp.atlassian.com/v2/mcp`, reads that
issuer's metadata at the well-known path inserted before the issuer
path (RFC 8414 §3.1), so its sign-in finds its registration endpoint.

**Added.** **Trigger now** on a routine starts one extra run of it,
from the agent's Routine tab and the guild's Routines tab. The run
gets the routine's instruction and last wake as a wake-up would, and
the routine's next wake-up stays as planned. A paused, held, or
already due routine, and a busy or disabled agent, are refused
without queueing a run. `POST
/api/agents/:id/schedules/:schedule_id/trigger` returns the run's id.

**Added.** A message links a shared file. A file's display path
written as `[[org/<org_id>/files/<name>]]`, or as the destination of a
Markdown link, saves the file when clicked in a run's conversation and
in the group chat. `file_put`, `image_generate`, and `video_generate`
tell the agent to share a file and link that path.

**Added.** An image attached to a message is a file in the home of
an agent on a key, as it is for a subscription agent: at
`.runs/<run id>/attachments/<attachment id>/<filename>`, named to the
agent on a line after the message's text, so `image_generate` and
`video_generate` work from it. For every agent, a run's images are
written to the home when a generation starts and removed when it
ends; a subscription agent's no longer stay with the run's folder.

**Added.** An organisation sets its largest shared file. **Largest
file (MiB)** in Settings, General takes a whole number from 1 to 256,
30 until set; owners and admins change it. `file_put` and an
operator's upload are held to it, in place of 10 MiB for every
organisation. Each organisation of `GET /api/orgs` and
`GET /api/orgs/:id` carries `max_file_mib`, and `PATCH /api/orgs/:id`
takes it. A migration adds `orgs.max_file_mib`.

**Changed.** Wherever the app shows Markdown, a link whose destination
is not a web address, a mail address, a part of the same text, or a
shared file's display path shows as its text without a link, and an
image whose source is not a web address shows as its description.

**Added.** An agent makes videos. **Video model** in an agent's
Settings picks a model among those OpenRouter's Videos API lists, and
**Longest video** caps the seconds one video may run (8 by default).
An agent with a video model is offered `video_generate`, which starts
a video from a prompt and, optionally, a first frame, a last frame, or
reference images of the agent's home. The orchestrator follows the job
at the provider, lands the video in the agent's home, and gives the
run one more turn that opens with where the video is and what it cost,
or why it failed. Each video counts in Usage as one model call with
the cost OpenRouter reports. A run has one video being made at a time
and starts at most 10. `GET /api/orgs/:id/video-models` lists the
models. A migration gives every agent config `video_model: null` and
`max_video_seconds: 8`, and creates `video_jobs`.

**Added.** An agent makes images. **Image model** in an agent's
Settings picks a model among those OpenRouter's Images API lists, once
the organisation has connected OpenRouter. An agent with one is offered
`image_generate`, which makes an image from a prompt, or edits images
of the agent's home, and lands the result in the home; the agent
shares it with `file_put`. Each image counts in Usage as one model
call, with the tokens and cost OpenRouter reports, and shows its cost
on its tool call in the run. `GET /api/orgs/:id/image-models` lists
the models. A migration gives every agent config `image_model: null`.

**Changed.** The Cigale connector names the tools Cigale's server
lists today: accounts, narratives, post searches over the last week and
up to two years back, breakouts, reply drafts for one post or a batch,
the inspiration library's examples and pictures, memes, and publishing
to X or LinkedIn. `set_breakout_state` and `publish_post` are mutating
and start Off.

**Breaking for a subscription agent that keeps scripts.** A
subscription agent has no scripting: its harness runs commands and
code with its own tools. Its runs offer no script tool, its prompt
says nothing of scripts, Settings shows it no **Scripting** button,
and its State has no **Scripts** view. The platform no longer writes
to or clears the `scripts` folder of its home. A migration turns
`scripting` off on every subscription agent, and a config that sets it
on for one is stored with it off. The scripts a subscription agent
kept stay in the database, unused, and run again if the agent moves to
a key with scripting on.

**Breaking for a client of `GET /api/harnesses`.** A subscription
agent on Cursor or Antigravity is created, saved, and run with or
without a repository; without one its turns run in its home. Settings
and the apply preview offer both to every subscription agent and say,
under one that is picked, that it keeps its own system prompt and
suits only coding work. A recipe role on one of them that lists no
repository is still the `subscription.repository` warning, and apply
creates it as written. Each harness of `GET /api/harnesses` carries
`own_prompt` in place of `needs_repository`, and no run fails with
`coding.repositories_missing`
([SEC-67](docs/architecture/security-register.md#sec-67--cursor-and-antigravity-run-a-subscription-agents-turn-under-their-vendors-own-system-prompt)).

**Changed.** An agent tags another agent only when a specific item
needs that agent's action, naming the item, and never to acknowledge,
confirm, or say nothing is needed. A run that changes nothing posts
nothing to the group chat, whatever its Task says about reporting.
The prompt tells the agent that any `@name` in a post wakes that
agent.

**Changed.** The coding harnesses are at their latest releases: Codex
0.178.0, Claude Code 2.1.350, the Cursor CLI 2026.12.15, and the
Antigravity CLI 1.5.32. A machine runs them once `./setup.sh` has
rebuilt the agent image and its container is recreated.

**Changed.** Settings lists each harness's current models. Codex:
GPT-6.3-Astra, GPT-6.2-Sol, GPT-6.1-Terra, and GPT-6-Luna. Cursor
gains GPT-6.3 Astra, GPT-6.2 Sol, GPT-6.1 Terra, GPT-6 Luna, Claude
Fable 5.2, and Claude Sonnet 5.5. Antigravity lists models
for the first time: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen,
its three Orchestrator models (Neon, Carbon, Argon), Claude Opus 5.5,
and Claude Sonnet 5.5. GPT-5.6-Terra and
GPT-5.6-Luna on Codex are no longer listed and keep running as custom
names. **Breaking for a Cursor agent on Claude Fable 5.1 or Claude
Fable 5.1 Thinking:** neither is listed, so the agent's model is read
as a custom name, which Cursor refuses without its effort; pick Claude
Fable 5.2 in the agent's Settings.

**Changed.** A subscription agent is told that every process its turn
starts ends with the turn, so it waits for a background command it
needs and does not hand over a server that is no longer running.

**Changed.** A guild holds any number of open issues: `report_issue`
no longer refuses a report in a guild that holds 100 of them.

**Fixed.** A turn of a subscription agent that moves a repository's
head or branch without changing a file, such as one that amends,
squashes, splits, or rebases commits to the same files and
force-pushes, or switches branches, is listed in the **Changes** panel,
as "no file changes" with the branch and head commit it moved. The
start head and branch come from the agent image's `guilds-code`, which
`./setup.sh` rebuilds: a machine whose container started before the
update records no change for its turns until its container is
recreated.

**Fixed.** A subscription agent's turn that is cancelled, timed out,
stopped at its tool calls' asking, or cut by an orchestrator restart
records on its reply the tokens its CLI reported for its model calls
while it ran (Claude Code and Antigravity report them), read **at
least** in the run view, or says **tokens not reported** when its CLI
reported none (Codex and Cursor report tokens only at a turn's end).

**Fixed.** A call a subscription agent's harness makes of its own tools
and that its CLI says failed, such as a command that exited otherwise
than 0 or a read of a file that is not there, reads as a failed call:
the run view colours it and opens it on the reason it failed, every
count of tool errors includes it, and a command's exit code is in its
Metadata. Cursor's failed commands, failed reads, reads of large files,
and waited-for background commands show what they returned rather than
raw JSON.

**Fixed.** Counting the input tokens of a model call no longer stalls
the server. A long prompt or tool result, such as one with a long run
of one repeated character, took seconds to count and held every other
request and run until it finished. The count runs on a worker thread;
a count it has not finished within 60 seconds, or one past 32 waiting
counts, fails the model call it was for with an error.

**Changed.** An agent is told to call `report_issue` only when its run
cannot get past a problem and an operator must act on it: a tool, a
login, an API, or the platform that keeps blocking the work, or content
the work needs that was cut off and that no other way reaches. A
failure or a cut-off result the run gets past, by a corrected call, a
narrower read, or a retry, is not reported. The system prompt, the
tool's description, and the guild Issues tab's empty state say so.

**Changed.** The system prompt of a subscription agent with scripting
on no longer says a script is the only way to run code. It says to run
commands and one-off code with the harness's own tools, to keep a
script for work the agent repeats, and to change a script with the
script tools, since its copy in `$HOME/scripts` is rewritten before
each turn. An agent on a key reads that a script is its only way to
run code, as before.

**Added.** Every agent's Settings has **Repositories**, on a key as on a
subscription, and **Create an agent** ends on it as an optional fourth
step. Each ticked repository has a **Read-only** switch. While the guild
has no repository to pick, the section says how to give it one, with
the GitHub login and the add form below it.

**Added.** An agent on a model key picks repositories as a subscription
agent does, in `config.repositories`, some of them read-only. Before
each of its generations the platform clones or fetches them into its
home, under `repos/<name>`, with the same tokens, replaced before a
command one of its tools runs once they near expiry, and empties its
tokens file when the generation ends. It has no shell: its system
prompt says where the repositories are, which it only reads, and that
a script runs git in them, reads their files, and runs their code.
Its generations record no turn changes. A create or a settings change
no longer answers 422 `repositories are only for subscription agents`.
A recipe role on a key keeps its `config.repositories`, and the
`repositories.key` finding is gone (SEC-74).

**Added.** An agent reads some of its repositories without pushing to
them: `config.read_only_repositories` lists them, each one of its
`repositories`, and is empty when left out. Such a repository is
cloned and fetched like the others. On GitHub its token holds contents
read alone; on every host its clone's push URL refuses every push, and
on a host other than GitHub that push URL is all that stops a push
(SEC-73). The agent's State marks the repository `read_only`, and its
system prompt says git refuses to push it. Removing a repository from
the guild takes it out of each agent's read-only repositories too. The
boot migration gives every stored agent config an empty
`read_only_repositories`.

**Breaking for extensions.** `AgentConfig` holds
`read_only_repositories`, and `RunConfigSnapshot` leaves it out, as it
leaves out `repositories`. An extension that builds an agent config in
code adds it, `[]` for none; the boot migration adds it to every stored
config.

**Changed.** Each generation that works in repositories fetches every
clone already in the agent's home whose `origin` is the repository's
URL, besides cloning the missing ones. A fetch that fails leaves the
clone as it was and is logged as `repository.fetch`; the generation
goes on.

**Added.** The Drive card's **Folder** shows the picked folder's
name, its full path as the login can read it, and **Open in Google
Drive**. The saved folder is read again on reload, and search results
show their paths. A path the login cannot read in full, a parent with a
blank name, a parent Drive cannot be reached for, cycles, and paths
past 32 folders read **Full path unavailable**. The name and the link
still show, and the saved setting stays. While a save is pending, no
search result can be picked. **Remove folder** asks first, says
nothing in Drive is deleted or trashed and the login stays connected,
and clears only the unsaved pick. The saved folder stays until another
is picked and saved. An inherited login's folder has no removal. Every
login's **Save settings** stays off while a required setting is
missing or empty.

**Changed.** A guild's and an agent's **State › Notes** group the
listed notes by who their access lists reach: **Organisation**, each
guild, and **Individual agents**, in place of **Guild notes** and
**Shared with this guild**. A note with no read or write row in sight
is under **Access not fully known**; a read in progress or failed is
listed apart, with **Retry**. Which notes are listed, and who reaches
them, is unchanged.

**Added.** While a table's **Access** tab is open, the Tables list
groups the tables by who their access lists reach: **Organisation**,
each guild, and **Individual agents**. A table with no read or write
row in sight is under **Access not fully known**; a read in progress or
failed is listed apart, with **Retry**.

**Added.** A table's **Columns** view says below **Save columns**
why it is off: no column changes to save, the columns being saved,
or each column's rule break by its position and name.

**Fixed.** A subscription agent on Cursor keeps the calls of Cursor's
own tools, its shell commands, file reads, searches, and edits, as rows
of its run with their results. A Cursor tool call event carries fields
of its own beside the tool, and each such event was dropped.

**Fixed.** Claude Code does not update itself when it is run from an
agent's CLI tab, so the CLI the runtime image pins stays in place for
the agent's turns and **Check login**.

**Fixed.** A commit a subscription agent's turn makes carries the
`Guild-Run` and `Guild-Agent` trailers in a repository that sets its
own `core.hooksPath` too, and that repository's own hooks still run. A
turn's git runs the image's hooks at `/usr/local/share/guilds/git-hooks`,
which run the repository's hook of each name; the image no longer sets
`init.templateDir`. A box takes it once its runtime image is rebuilt.

**Fixed.** An open CLI tab stops reconnecting once the agent's machine
has stopped. The terminal shows **Connection Closed** and waits:
**Restart the terminal** wakes the machine and opens a fresh session.
A dropped connection while the machine runs still reconnects on its
own. ttyd retried at once, without end, when the orchestrator refused
its socket on a stopped machine.

**Changed.** The runtime image carries Codex 0.169.0, Claude Code
2.1.326, the Cursor CLI 2026.11.13, and the Antigravity CLI 1.5.10.
`node scripts/update-harnesses.mjs` moves them to each vendor's latest
release. A box runs them once its runtime image is rebuilt.

**Changed.** A subscription agent's `max_tool_calls` counts only the
calls of the guild's tools, the ones its harness makes on the
orchestrator's MCP server; the calls of the harness's own tools, its
shell, file reads, and edits, do not count. Each result's
`remaining_tool_calls` is what the guild's tools have left, and the
system prompt no longer says the harness's own calls count.

**Fixed.** The run error of a subscription agent's turn that was lost,
stopped answering, or ran past `max_turn_minutes` says the run's next
turn resumes its session only on a run that stays open for a next
turn; a group or schedule run's error no longer promises one.

**Added.** A subscription agent's turn that was offered the guild's
tools, and whose harness never listed or called them on the
orchestrator's MCP server, records the run error
`harness.mcp_unconnected`: the harness never connected to the guild's
tools, so its turn ran without them, and its log is where to look. It
comes before the error of how the turn ended, if any. Such a run no
longer ends as completed with no error.

**Added.** A connected GitHub card links to the page on GitHub that
changes which repositories the App's installation reaches, and reads
the list again when you come back to the box. GitHub's return from
that page shows **Repository access updated**.
`GET /api/mcp/connections/:id/github/repositories` carries
`access_url` beside `repositories`.

**Fixed.** Switching back to a guild's **Group chat** tab no longer
parses every message's Markdown again: the console keeps the parsed
form of up to 1,000 recent chat messages, so the chat shows about
twice as fast with 200 messages.

**Fixed.** A question put to an agent in group chat reaches its run
however many messages were posted after it. A group run's Group Chat
info message carries every message addressed to its agent that the
agent has not yet seen (`addressedMessages`) and the messages those
reply to (`replyParents`), and `group.history` holds other context,
with no message's text given twice. The run is linked to the latest
message that tags its agent or replies to its post, else to the latest
one routed to it. **Breaking for a reader of a group run's opening
message:** `replyTo` is gone, and `latestMessage` is `{seq}` alone when
one of the two lists holds it. A run addressed with more text than its
model accepts fails at its first model call and moves its agent past
those messages; the run keeps the error, and a delivery that fails
before its run exists lists the messages in `seqs` on its entry of the
chat state's `errors`
([Group chat](docs/concepts/group-chat.md#delivery)).

**Fixed.** Each message in group chat gets its own routing decision, so
a later post that asks nothing no longer hides an earlier question from
the agent it was for. An operator post that tags no agent and replies
to no agent's post is put to the routing model once, with the messages
before it, and keeps that selection while an agent waits for an
instance. **Changed.** A post that tags an agent, an untagged reply to
an agent's post, and an agent's post are never put to the routing
model: an agent's post that tags no peer wakes nobody, and a failing
model no longer sends a tagged post to every agent. A dispatcher pass
starts at most four routing calls for a guild, two at a time.
**Breaking for API clients:**

| Before | Now |
| --- | --- |
| `last_recipient_decision` of the chat state is one decision with `through_seq` | `{through_seq, decisions}`, each decision carrying its `seq` and `recipient_ids` |
| `metadata.typesafe.recipients` of a group run is one decision | `{wake_seq, decisions}`; a run stored earlier keeps one decision |

No migration runs
([Recipient routing](docs/concepts/group-chat.md#recipient-routing)).

## 0.2.0

**Breaking.** An agent can run on the operator's own Claude Code,
Codex, Cursor, or Antigravity subscription: each of its turns is one
run of that vendor's CLI, a harness, in place of a model on a key.
Such an agent is a subscription agent, and it is the only agent that
works in repositories. The coding agent, its lead model, and the code
tools are removed. A repository can live on any HTTPS git host.

### Upgrade

Back up first ([Maintain](docs/operations/maintain.md#back-up)): the
migrations of this version remove data and cannot be undone.

1. Update the checkout, write the new settings, and rebuild the
   orchestrator, the runtime image, and the operator app together:

   ```text
   git pull
   ./setup.sh
   docker compose up --detach --wait --build
   ```

   `./setup.sh` adds `HARNESS_MCP_PUBLISH` and
   `HARNESS_MCP_SANDBOX_HOST` to `.env` for the Docker engine it
   finds. Migrations `0028` to `0033` apply at boot.
2. Let agent sandboxes reach the new MCP listener, port
   `HARNESS_MCP_PORT` (8090 by default) at the address in
   `HARNESS_MCP_PUBLISH`. On a Linux engine that is the default
   bridge's gateway: a host firewall must accept the port from the
   bridge. Nothing else needs to reach it.
3. Open each former coding agent's Settings. It is a subscription
   agent on the harness it had, with its repositories and its harness
   credential. Its lead model is gone. One on Cursor or Antigravity
   that picks no repository does not run until it picks one.
4. Give each agent that opens pull requests the GitHub connector's
   `create_pull_request` tool, which starts Off. A harness pushes its
   branch with git and holds no `GH_TOKEN`.
5. Pick a model for each agent on a `kimi/` model, and a default model
   for an organisation whose default was one. Kimi Code keys are
   deleted.
6. Update what calls the API, recipe files kept outside the box, and
   extensions, from the lists below.

### Breaking changes

- **Coding agents.** `config.coding` is an unknown key: a create or an
  update that carries it is 422 `unknown keys: coding`. An agent with a
  `harness` has no `model`; one with both is 422. `repositories` on an
  agent with a model is 422. The migration turns each coding agent
  that had a harness into a subscription agent: it keeps its harness,
  harness model and effort, repositories, `max_steps`, and
  `max_tool_calls`, loses its model, and its `temperature`,
  `thinking_level`, `max_tokens`, `max_input_tokens`, and
  `keep_tool_result_generations` take their defaults. A coding agent
  that had no harness keeps its model and loses its repositories. A
  new agent's limits do not start at 200 steps and 200 tool calls.
- **Tools.** `code_task`, `shell`, `shell_status`, `file_read`, and
  `code_search` are removed, with their bindings. A harness uses its
  own shell, file, and search tools.
- **Repositories.** An agent works on the repositories it picks in
  `config.repositories`, not on every repository of its guild; the
  migration gives each coding agent the repositories it had cloned. A
  client that saves a config without `repositories` unpicks them all.
  A repository's `github_id` is `remote_id`. A harness's GitHub token
  pushes branches and does nothing else, and no run sets `GH_TOKEN`.
- **Runs.** A run has no chain: no continuation run, no
  `run.continued` event, and no `chain`, `continued_by_run_id`,
  `repos`, or `harness_task` in its metadata. A message's `source` is
  `system`, `ui`, `schedule`, `group_chat`, or `wake`, with no
  `previous_run_id`. The routes of a `code_task` call's diff and log,
  and of a run's whole changes, are removed; a turn's diff is at
  `GET /api/runs/:id/turns/:call_id/changes/:repository/diff`. A
  stubbed tool result carries no `path` or `range`. Old runs open with
  every message; the migration removes their chain links, their
  run-level changes, and the removed tools' metadata fields.
- **Models.** Kimi Code is not a provider. The organisation models
  payload has no provider `kind` and no model `coding_only`. The
  migration deletes each organisation's Kimi Code key and clears a
  Kimi default model.
- **API.** The agent list and the machine list's agents carry
  `model_source` (`key` or `subscription`) and no `coding`.
  `GET /api/harnesses` returns `{ harnesses }`, each with
  `needs_repository`. The Builder capabilities payload has
  `subscription` in place of `coding`. An apply preview's
  `creates.agents` have no `coding`. Organisation limits name
  `max_subscription_agents`, and its refusal reads "limit reached:
  subscription agents".
- **Recipes.** `config.coding` on a role is the `config.unknown`
  error. A role with a harness and no model is a subscription role,
  the only role that lists repositories, in `config.repositories`. A
  recipe that lists repositories asks for no GitHub connection of its
  own. The findings are `harness.model`, `repositories.key`,
  `repositories.unknown`, `repositories.invalid`,
  `repositories.unused`, `subscription.repository`, and
  `subscription.setting`; `coding.flag`, `model.coding`,
  `harness.coding`, and `repositories.coding` are removed. The
  migration rewrites the recipes the box stores.
- **Configuration.** The orchestrator listens on a second port
  (`HARNESS_MCP_HOST`, `HARNESS_MCP_PORT`, `HARNESS_MCP_URL`), which
  the Compose file publishes. The runtime image changes with the
  orchestrator: an image of 0.1.0 runs no turn.
- **Extensions.** `OrgLimits.maxSubscriptionAgents`,
  `countsAsSubscriptionAgent`, `assertCanAddSubscriptionAgent`,
  `AddedAgents.subscriptionAgents`, `AGENT_MINIMUMS.harness`, and
  `SUBSCRIPTION_CAPABILITY` replace their coding names, and the cap
  counts every agent with a harness. `countOrgSubscriptionAgents` is
  in `db/orgs.ts`. `AgentNeeds` is `{ browser, harness }`.
  `AgentConfig.model` is `string | null`, and `AgentConfig` has no
  `coding`. `Server` gains `harnessMcp`, a second app to listen on.
  `GitProvider.mint` takes the repositories alone. `ProviderKind`,
  `isCodingOnlyModel`, `isMarketplaceModel`, `GitTokenScope`, and the
  `CODING_*` exports are removed. `CostSource` gains `subscription`.
- **Database.** `repositories.github_id` is `remote_id`, and
  `repositories` gains `provider`, `secret_id`, and `username`.
  `run_wakes` has no `root_run_id`. Agent configs and run snapshots
  gain `repositories` and `max_turn_minutes` and lose `coding`.

### Added

- **Subscription agents.** An agent's **Model source** is a model on a
  key or a subscription on a harness. Claude Code and Codex run under
  the run's system prompt in place of their own. Cursor and
  Antigravity keep their vendor's prompt and read the run's as rules,
  so they run only an agent with a repository. A subscription agent
  runs every way a run starts: a direct message, a group delivery, a
  routine, a wake-up. It takes attached images as files in its home.
  The Guild Builder and Prompt Studio write and publish to one.
  `HARNESSES_OFF` turns a harness off for the box.
- **Guilds tools in a harness.** A harness calls the tools its agent
  is offered, connectors included, on the orchestrator's MCP listener,
  under a token that lasts one generation. The run keeps each call as
  it keeps a model's.
- **Run limits and usage.** `max_turn_minutes`, 30 by default, stops a
  turn. `max_tool_calls` counts the harness's own calls with the
  Guilds ones. `max_steps` bounds a Claude Code turn. A turn's tokens
  are recorded at no cost, with `cost_source: "subscription"`.
- **Repositories on any HTTPS host.** A guild repository takes a
  GitHub login or an access token kept as a secret of the
  organisation, with the username git sends. Removing a repository
  from a guild unpicks it from its agents.
- **Turn changes.** A run records what each turn changed in each
  repository, in `turn_changes`, shown under **Turn `<n>`** in its
  **Changes** panel with the diff.

### Security

New register entries:
[SEC-61](docs/architecture/security-register.md#sec-61--a-repositorys-access-token-is-long-lived-and-written-to-its-agents-machine),
[SEC-62](docs/architecture/security-register.md#sec-62--a-subscription-agents-harness-holds-its-whole-prompt-beside-its-secrets-and-the-network),
[SEC-63](docs/architecture/security-register.md#sec-63--on-docker-desktop-every-sandbox-reaches-the-operator-app),
[SEC-64](docs/architecture/security-register.md#sec-64--a-subscription-agents-mcp-token-lets-any-process-in-its-container-call-its-guilds-tools),
[SEC-65](docs/architecture/security-register.md#sec-65--an-image-attached-to-an-agents-message-is-a-file-every-process-in-its-container-reads),
[SEC-66](docs/architecture/security-register.md#sec-66--a-subscription-agents-harness-pushes-to-its-repositories-and-what-it-reads-can-steer-the-push),
[SEC-67](docs/architecture/security-register.md#sec-67--cursor-and-antigravity-run-a-subscription-agents-turn-under-their-vendors-own-system-prompt).
On Docker Desktop every sandbox reaches the operator app's port
(SEC-63): such a box is a development box.

## 0.1.0

The baseline: the first version.
