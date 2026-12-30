# Machines

A machine is where agents do their work. It is a share of the host's
CPU, memory and disk that an [organisation](organisations.md) gives to
the [agents](agents.md) it places there: a **resource pool**. Every
agent sits on exactly one machine of its organisation, and many agents
share one machine. A machine never spans organisations.

Each [instance](agents.md#instances) of an agent runs in a container of
its own, inside its machine's pool. The container runs its commands, its
[browser](browser.md) and its coding harness, and sees one folder of the
host: the instance's own [home](agent-home.md). The machine's size
decides which agents it can take: an agent with a browser or with
[coding](coding/index.md) on needs a bigger machine.

## Why it exists

Agents need a computer to run commands, open web pages, and edit
code. A container per instance keeps one agent's files, logins and
processes out of another's reach. Most instances sit idle most of the
time, and an idle one has no container: it stops, and takes no memory
until its next work.

Agents share machines, and the organisation decides how many it runs
and how big they are. The containers of one machine share its CPU and
memory: together they never take more than the machine's size.

## How it works

```mermaid
flowchart TD
  Org[Organisation] --> M1[Machine 'default'<br/>standard: 1 CPU, 2 GiB]
  Org --> M2[Machine 'build'<br/>code: 2 CPU, 4 GiB]
  M1 --> A1[Agent, instance #1<br/>container, home]
  M1 --> A2[Agent with browser, instance #1<br/>container, home, Chrome]
  M2 --> A3[Subscription agent, instance #1<br/>container, home, repos]
  M2 --> A4[Subscription agent, instance #2<br/>container, home, repos]
```

### Tiers

A machine has a tier. Two tiers have a fixed size, and the third lets
the organisation pick one.

| Tier | CPU | Memory |
| --- | --- | --- |
| Standard | 1 | 2 GiB |
| Code | 2 | 4 GiB |
| Custom | 0.5 to 8, in steps of 0.25 | 512 to 8192 MiB |

Which agents a machine takes depends on its size, not its tier
([Machine sizing](#machine-sizing)).

Every container runs the same runtime image. It carries Chromium and
the coding toolchains. A machine also has a disk cap: the most its
agents' homes may hold together, 10240 MiB by default.

By default a new organisation starts with one Standard machine named
`default`. An organisation that needs more room resizes a machine or
adds another one.

### Machine sizing

Machine sizing has two rules: each agent has a minimum, and a machine
may take more agents than it could run all at once.

**An agent's minimum.** Each capability has the smallest machine it
runs on:

| What the agent has on | CPU | Memory |
| --- | --- | --- |
| Every agent | 0.5 | 256 MiB |
| Browser | 1 | 2 GiB |
| A subscription (a harness) | 2 | 4 GiB |

An agent's minimum is the largest of the minimums of what it has on,
CPU and memory each. It is not their sum: Chrome and the harness run
only while the agent works. A machine below an agent's minimum
refuses it. With these values a Standard machine takes browser
agents, a Code machine takes subscription agents,
and a Custom machine takes whatever its size meets.

**Overcommit.** A machine's planned load is the sum of its agents'
minimums. Few agents work at once, so a machine takes more than it
could run together. Its capacity is its size times the overcommit
factors:

| Resource | Factor | Capacity of a Standard machine |
| --- | --- | --- |
| CPU | 5× | 5 CPUs |
| Memory | 3× | 6 GiB |

Memory gets the lower factor. Too little CPU slows agents down. Too
little memory gets their processes killed.

A placement past either capacity still saves. The app warns that
agents on the machine may slow down or run out of memory when many
work at once. Agents of guilds the viewer cannot see still count
toward the planned load.

**Disk.** Disk is reserved the same way. Each agent has its own disk
cap, which each of its homes may reach. The caps of the homes a machine
stores are what is reserved of its disk cap, wherever their agents run.
What the sum leaves is unreserved.
An agent whose cap is no larger than the unreserved room can fill its
own cap before the machine reaches its cap. A placement past it still
saves, and the app warns.

### Placement

An agent is placed on a machine when it is created. With one machine
in the organisation the agent goes on it. With more, the operator
picks one. An agent goes only on a machine at or above its minimum.
Turning the browser on is refused when the agent's machine is below
the minimum that sets. A subscription agent
([Agents](agents.md#model-source)) goes only on a machine whose image
carries its harness; a machine in which no container ever started is
taken to carry it.

### Changing an agent's machine

An agent can change to another machine of its organisation, whatever its
instances are doing. An instance that runs keeps its container until it
stops, and its next start is in the new machine's pool. When the new
machine's size gives the instance another ceiling, its next work replaces
the container instead. Its home stays
where it is stored: nothing is copied or renamed
([Change rules](#change-rules)).

### An instance's lifecycle

An instance's container does not run all the time. It starts when it is
needed and stops when it is idle. The home stays.

```mermaid
stateDiagram-v2
  [*] --> Stopped
  Stopped --> Running: a generation, the Browser tab, or the CLI tab
  Running --> Idle: its generation ends, or a tab started it
  Idle --> Running: a generation starts
  Idle --> Idle: operator input in Browser or CLI restarts the timer
  Idle --> Stopped: 5 minutes idle, or Stop
```

The container starts on the instance's first generation, or when the
operator opens its Browser tab or starts its CLI tab. It stops 5 minutes
after its last generation ends, or after the last operator input in
those tabs, and when the operator clicks **Stop**. Its browser is closed
first, its logins saved, and its terminal stops with it. The next work starts a new one
([Idle timer](#idle-timer)).

So:

- the runs of one instance share its container and, while it is up, its
  processes; other instances, of the same agent too, share neither
- only one generation runs at a time for an instance; instances on one
  machine generate at the same time
- files in the home, the browser profile included, survive a new
  container
- packages installed outside the home and live processes end when the
  container stops

Making a machine larger, or changing an agent's browser settings,
replaces the containers it affects: an idle one stops at once, and one
that generates stops when its generation ends. The next work starts a
new one. A secret change replaces none. Making a machine smaller stops
its instances first, and is refused while one generates
([Resizing](#resizing)).

### When memory runs out

An instance has a ceiling of its own, and the instances of one machine
share the machine's memory. When either is full, the kernel ends a
process of the instance: a command, a browser page, or the coding
harness. It picks the one that holds the most memory, and a browser page
before a command of about the same size. The container and its command
daemon stay up, so the orchestrator still reaches the instance. One full
machine can cost several instances a process.

A command that writes files faster than the disk takes them also fills
the memory, with what is not written yet, and can be ended for it. When
memory is still full and the agent has no process left, the container
stops, and the instance's next work starts a new one
([Which process is ended](../architecture/orchestrator.md#which-process-is-ended)).

The orchestrator looks for this in every running instance at the end of
each generation and every minute. When it finds one:

- The run whose generation the container last ran shows it, with whose
  limit was reached: "a process of this agent was stopped for memory:
  the instance reached its 2 GiB ceiling", or "its machine build reached
  its limit". The generation goes on, unless the process was its
  harness.
- The instance's container is replaced: an idle instance stops at once,
  and one that generates stops when its generation ends. The next work
  starts a new container, with the home as it was.

The container tells how many processes it lost, and not which. Any of
them can be one the container needs, so every container that lost one is
replaced.

An instance that reaches its own ceiling needs lighter work. A machine
that reaches its limit needs more memory, or fewer agents at work on it.

### Trust between agents

Commands run as root in the instance's own container. It mounts the
instance's home alone, so an agent reads no other agent's files, git
tokens, Chrome profile or processes, on its machine or on another.
A container's command daemon refuses a request without that container's
token
([Security register](../architecture/security-register.md#sec-112--a-sandbox-could-run-commands-in-another-sandbox-through-its-command-daemon)).

Whether a container connects to another's address depends on the
network the box runs them on, `SANDBOX_NETWORK`. On the default one it
cannot. On one that lets containers connect, such as Docker's `bridge`,
it can, unless the host's firewall drops it: an agent then drives the
browser of any other instance on the host whose browser is up, with its
logins
([Security register](../architecture/security-register.md#sec-113--a-sandbox-can-drive-the-browsers-of-another-sandbox-on-its-bridge)).

Agents on one machine share its CPU and memory. When they
together reach the machine's memory, the kernel ends a process of one of
them ([When memory runs out](#when-memory-runs-out)). So an agent can slow another on its machine, or cost it a process.
An operator cannot place an agent on a machine that hosts an agent of a
guild they cannot see
([Security register](../architecture/security-register.md#sec-26--a-member-could-place-an-agent-beside-a-private-guilds-agents)).

### Instances

Every [instance](agents.md#instances) of an agent is on the agent's
machine, and `maxAgentsPerMachine` counts instances. A change of machine
takes them all.

## In the app

### Settings › Machines

The organisation's **Settings** page has a **Machines** tab. It lists
every machine of the organisation with:

- its tier, CPUs, and memory
- the agents on it, each with its guild and its Browser and
  Subscription flags; an agent's name opens its Settings on the Machine section
- the agents on another machine that have a home or a container left on
  it, each saying which
- the planned load bars, CPU and memory, against its capacity
- the disk the homes it stores use against its disk cap

A **Sizing** line above the machines states the agent minimums and
the overcommit factors. Owners and admins create a machine (name,
tier, on Custom the CPUs and memory, and the disk cap), resize one,
and delete one no agent is [tied](#ties) to. A machine cannot shrink below
the minimum of an agent on it, nor while an instance on it generates. The
form says when the size it holds is smaller, and that saving it stops the
machine's running instances. Other members see the tab read-only.

### The machine picker

The create dialog and the agent's Settings place the agent with the
**Machine** picker, when the organisation has more than one machine.
With one machine, the dialog's Machine step names it in place of the
picker.

The picker shows each machine's tier and size. Machines below the
agent's minimum are disabled and marked too small. Under the chosen
machine, the planned load bars show CPU and memory: the sum of the
minimums of the agents already on it, what this agent adds, and the
capacity. The sizing rules are stated under the bars. Past either
capacity, the app still saves and warns that agents on this machine
may slow down or run out of memory when many work at once; resize it
or pick another machine. One line says that agents on one machine
share its CPUs and memory, each in a container of its own.

A subscription agent's Settings hint "Subscription agents need a Code
machine."

**Disk** shows under the picker. It sets the agent's own disk cap
([Agent home](agent-home.md#in-the-app)), weighed against the machine
that stores the agent's homes: the picked one for a new agent, and the
one they were made on for an agent that has homes.

In the agent's **Settings**, the **Machine** section holds the picker
with its planned load bars and **Disk** under it, as in the create
dialog. Saving another machine moves the agent there: an instance that
runs moves when it next starts. The agent's
[instances](agents.md#in-the-app) are listed under it, each with
**Stop** unless it is stopped.

The **Model** section greys out **Browser** while it is off and the
machine is below the minimum it would set, with a
line naming both sizes.

The recipe apply preview has the same picker, and warns the same way
([Applying recipes](applying-recipes.md)).

## Rules and limits

| Rule | Value or behaviour |
| --- | --- |
| Machines in a new organisation | one Standard machine named `default`, unless deferred |
| Machine name | lowercase letter first, then lowercase letters, digits, `-`; up to 63 characters; unique in the organisation |
| Custom size | 0.5 to 8 CPUs in steps of 0.25; 512 to 8192 MiB |
| Machine disk cap | 10240 MiB by default |
| Instances on one machine | as many as the organisation's plan says; no cap in core |
| An instance's own ceiling | 1 CPU and 2 GiB; 2 CPUs and 4 GiB on a subscription; never above its machine's size |
| Agent minimum | 0.5 CPU and 256 MiB; 1 CPU and 2 GiB with a browser; 2 CPUs and 4 GiB on a subscription |
| Subscription agent | only on a machine whose image carries its harness |
| Overcommit | planned load up to 5× the CPUs and 3× the memory; past it the app warns but saves |
| Disk reservation | agents' caps past the machine's cap: the app warns but saves |
| Who manages machines | owners and admins; other members read |
| Delete | refused while the machine has agents or stores a home, or when it is the last machine |
| Resize | refused below the minimum of an agent on it, and to a smaller size while an instance on it generates; a smaller size stops its instances first, a larger one replaces their containers once idle ([Resizing](#resizing)) |
| Idle stop | per instance, 5 minutes after its last generation or tab input |
| Stop | refused while the instance generates |
| A process stopped for memory | shown on the run; the instance's container is replaced once it is free |
| Change of machine | takes effect at each instance's next start; no home moves |

## Reference

### The machine row

A machine is a row in `machines`:

- `name`, matching `^[a-z][a-z0-9-]{0,62}$` and unique in the
  organisation
- `box`, the tier: `standard`, `code`, or `custom`
- `cpu` and `memory_mib`, on a custom machine only
- `max_workspace_mib`, the disk cap over every home on it, default
  10240
- `harnesses`, the coding harness CLIs its image carries, as the
  image lists them in `/usr/local/share/guilds/harnesses`. The
  orchestrator reads the list when it creates a container in the
  machine's pool and stores it when it changes. It is null until one
  first started ([Harnesses](coding/harnesses.md))

The boot seed includes a `standard` machine named `default`. Personal
organisations and organisations created through `POST /api/orgs` get
the same initial machine unless a creation hook defers it. Placing an
agent requires a machine.

The disk a machine uses, `workspace_mib` in its payload, is the sum of
the homes it stores as each was last measured, null before the first
measure. A home counts where it is stored, also once its agent runs on
another machine.

Its size is its tier's: CPU `1` and `2048` MiB for `standard`, CPU `2`
and `4096` MiB for `code`, and the machine's `cpu` and `memory_mib` for
`custom`. Its directory on the host is `WORKSPACE_ROOT/<machine id>`. It
holds the homes of the instances made while their agent was on it
([Agent home](agent-home.md)).

### HTTP

| Route | Who | Body or result |
| --- | --- | --- |
| `GET /api/orgs/:id/machines` | members | each machine with `cpu`, `memory_mib`, `max_workspace_mib`, `workspace_mib`, `allocated_workspace_mib`, `harnesses`, `planned_cpu` and `planned_mib` (its planned load), `agents`, those [tied to it](#ties) (`id`, `name`, `guild_id`, `guild_name`, `tie`, `browser`, `model_source`, and `instances`, how many it has on the machine), and `hidden_agents` and `hidden_instances`, the number of tied agents of guilds the caller cannot see and of their instances on it, which `agents` leaves out |
| `POST /api/orgs/:id/machines` | owners, admins | `name`, `box`, `cpu`?, `memory_mib`?, `max_workspace_mib`?, `execution_target`?; 201 with the machine |
| `PATCH /api/orgs/:id/machines/:machine_id` | owners, admins | the same fields except `execution_target`; omitted fields retain their values |
| `DELETE /api/orgs/:id/machines/:machine_id` | owners, admins | 204 |
| `PUT /api/agents/:id/machine` | anyone who sees the guild | `machine_id`; changes the agent's machine and returns the agent |
| `POST /api/agents/:id/instances/:instance_id/stop` | anyone who sees the guild | stops the instance; 204 |

- Another organisation's id, or an unknown machine, is 404.
- A write by a member who is neither owner nor admin is 403.
- `name` and `box` are strings; `cpu`, `memory_mib` and
  `max_workspace_mib` are numbers. A field of another type is 422.
- An unknown key is 422. With an [execution target provider](../architecture/extension-points.md),
  machine and guild creation accept an opaque `execution_target` string.
  A machine keeps that target through resizes. A create without `name` is 422. A
  create without `box` makes a `standard` machine.
- `cpu` or `memory_mib` on a tier other than `custom` is 422. A
  custom machine needs both; an update that keeps it custom keeps the
  current ones. A body that moves a machine to `standard` or `code`
  drops them.
- `cpu` outside 0.5 to 8 or off a 0.25 step, `memory_mib` outside 512
  to 8192 or not an integer, and a `max_workspace_mib` that is not a
  positive integer or is above 2147483647 are 422.
- A name the organisation already has is 409.
- Deleting a machine an agent still depends on is 409. The message
  names the agents, and counts those of guilds the caller cannot see,
  for each of three causes:
  - agents are on the machine; move or delete them first
  - it stores the homes of agents that changed machine; it can be
    deleted once those agents are deleted
  - it still runs containers of agents that changed machine; it can be
    deleted once those containers have stopped
- Deleting the organisation's last machine is 409.
- Deleting a machine removes its directory.
- Changing a machine's tier or size to below the minimum of an agent
  on it is 409.
- A change of a machine is 409 when another change of it was saved
  since the request read the machine. Nothing is written.
- Giving a machine fewer CPUs or less memory is 409 while an instance on
  it, or with a container in its pool, generates; the message says how
  many do. It is 409 too when an agent is placed on the machine
  meanwhile. It is 503 when a container
  there does not stop, or its host cannot be read. The machine keeps its
  size. These alone can leave its idle instances stopped: a change refused
  for its name, its size or its placement stops none, unless what refuses
  it came about meanwhile ([Resizing](#resizing)).
- The organisation policy's `maxMachines` caps the machines. Past
  it, a create is refused with a limit error (409).
- The policy's `maxAgentsPerMachine` caps the instances on one machine.
  Past it, a placement is refused with a limit error (409).
- Both caps are unset in core.

### Ties

An agent is tied to a machine in one of three ways (`machineTies`,
`apps/orchestrator/src/db/machines.ts`). One with several has the first:

| `tie` | The agent |
| --- | --- |
| `placed` | is on the machine |
| `home` | is on another, and the machine stores the home of an instance of it |
| `container` | is on another, and a container of it is still in the machine's pool |

| What reads the agents of a machine | Which it means |
| --- | --- |
| The machine list, `hidden_agents`, the refusal of a deletion, and the refusal of a [placement](#placement) beside a guild the caller cannot see | every tie |
| `instances`, `hidden_instances`, the planned load, `maxAgentsPerMachine`, and the smallest size a machine can be given | placed |
| `workspace_mib`, `allocated_workspace_mib`, and the disk cap | home, of an agent placed there or not |

### Sizing in code

Both sizing rules live in `apps/orchestrator/src/machines/index.ts`
(`AGENT_MINIMUMS` and `OVERCOMMIT`). The app mirrors them in
`apps/web/src/features/machines/machines.ts`, and states them on
Settings › Machines, under every planned-load meter, and on the recipe
page.

- `planned_cpu` and `planned_mib` in `GET /api/orgs/:id/machines` are
  the sums of the agents' minimums, agents of hidden guilds included.
- `allocated_workspace_mib` is the sum, over the homes the machine
  stores, of their agents' own `max_workspace_mib`, agents of hidden
  guilds included. A stored cap above 2147483647 counts for that. What it
  leaves of the machine's `max_workspace_mib` is unreserved.
- The Machines tab, the machine picker, and the apply preview warn
  past either capacity.
- The agent's **Disk** field warns past the unreserved disk.

### Placement

Agent create takes `machine_id`. With one eligible machine for the
guild the agent goes on it, and the field may be left out.
With more, it is required (422 without it). `PUT
/api/agents/:id/config` takes `machine_id` too, and changes the agent's
machine when it names another one. Agent payloads carry `machine_id` and
`machine` (`id`, `name`, `box`).

- Creating an agent on a machine below its minimum is 422.
- Turning `browser` on is 422 when the agent's machine is below the
  minimum that sets.
- Changing an agent to a machine below its minimum is 422.
- Creating a subscription agent on a machine whose image lacks its
  harness, or changing one to it, is 422, with a message that names the
  harness and the machine and says to pick another machine or build
  the runtime image with the harness.
- Agent create, a `machine_id` in `PUT /api/agents/:id/config`, and a
  change of machine are 403 on a machine an agent of a guild the caller
  cannot see is [tied](#ties) to
  ([SEC-26](../architecture/security-register.md#sec-26--a-member-could-place-an-agent-beside-a-private-guilds-agents)).
  The transaction that writes the placement decides it, with the
  organisation's machines locked, so of two placements on one machine the
  later sees the earlier.
- A placement that takes a machine past the policy's
  `maxAgentsPerMachine` is 409 `machine <name> is full`.

### Display and ports

Each container has a network of its own, so every instance has the same
display and ports (`INSTANCE_PORTS`,
`apps/orchestrator/src/sandbox/ports.ts`):

| What | Value |
| --- | --- |
| X display | `:10`, its VNC server on `5910`, on loopback |
| Chrome DevTools | `9300`, on loopback |
| DevTools relay (gost, to Chrome DevTools, with each request's Host set to Chrome's) | `9400` |
| noVNC | `6100` |
| ttyd | `7700` |
| The agent's own servers | `20000` to `20099` |

The relay and noVNC listen on the container's address and ask for no
credential, and so does a server the agent starts on it. Which other
containers reach them is the network's
([Trust between agents](#trust-between-agents)).

### Change rules

`PUT /api/agents/:id/machine` records the agent's machine and that of
each of its instances, in one transaction. Each instance keeps
`home_machine_id`, the machine its home is stored under. An added
instance's home is stored beside the first one's.

The change is refused in these cases:

- The body has no `machine_id` (422).
- The two machines are not on the same worker: another host, host
  generation or volume (409).
- An agent of a guild the caller cannot see is [tied](#ties) to the
  target machine (403).
- The target machine is below the agent's minimum (422).
- The box runs no generation loop (503, `generation is
  unavailable`).

### The container

An instance has at most one container. The container's identity at the
sandbox server is the instance's id, so the server refuses a second one,
from any orchestrator, with a 409.

It carries these labels:

- `instance_id`, `agent_id`, `org_id` and `machine_id`
- `cpu` and `memory`, its own ceiling
- `pool`, the name of its machine's pool, and `pool_cpu` and
  `pool_memory_mib`, the size of its machine
- `browser`, Chrome's language, or `off` for an agent without a browser
- `image` and `daemon_token`, fingerprints of the image reference and of
  its command daemon's token
- `creation`, the start that created it, which no other container has
- `install_id`, the [install](#the-install) that created it
- `host_id`, the host it runs on: `local`, or the one a provider with
  several names
- `worker_generation`, the worker that created it, on a host that has one

`install_id`, `host_id`, `worker_generation`, `machine_id`,
`instance_id` and `creation` tell a container from every other that has
had its identity. The orchestrator removes the container that carries
the ones it read, and no other.

It mounts the instance's home at `/home/<instance id>` and no other
folder of the host. It belongs to the machine's
[resource pool](../architecture/deployment.md#resource-pools), which has
the machine's CPU and memory, and a limit on processes of two for each
MiB of that memory and 4096 at least (`machinePool`,
`apps/orchestrator/src/sandbox/runtime.ts`). The pool is the
[install's](#the-install) own: its name is the machine's id, `_`, and 16
hexadecimal characters of the SHA-256 of the install's id
(`machinePoolName`).

A container **fits** its instance when it carries the labels a start
would give it now, `creation` aside. One left in the pool of a machine
its agent changed from is compared on every label but `machine_id`,
`pool`, `pool_cpu` and `pool_memory_mib`, and its `pool` is the one this
install gives that machine. The labels are the only record of what
a container was made from, so a change is seen whenever it lands: during
a start, or while the orchestrator was down. A **retired** container,
whose row has `retired`, no longer fits either. One is retired when it
lost a process for memory, or when the harness of a
[turn](runs.md#harness-turns) in it was not seen to stop, since that one
may still work in the home.

- A start uses the instance's running container when it fits, and
  removes it otherwise.
- When a generation ends, when an agent's config or a machine's size is
  saved, and every minute, the orchestrator stops the instances that do
  not generate and whose container no longer fits. A changed image or
  `OPENSANDBOX_API_KEY` counts too.

A container that serves a whole machine, as
those of versions before instances had their own did, mounts every home
of the machine: a start removes it before it creates one on a home of
that machine. A start whose container cannot be established starts
nothing and fails with the reason:

- the container that holds the identity does not go
- the container that holds the identity, or one that mounts the
  machine's homes, is another install's
- the machine's pool is not in place

`instance_runtimes` holds a row for each instance with a container:

| State | Meaning |
| --- | --- |
| `starting` | written before the container is created |
| `running` | the container runs |
| `stopping` | written before the container is removed |
| `unknown` | a start or a stop failed, and the container is still to be looked at |

The row's `memory_kills` counts the processes of its container noticed
ended for memory, and `retired` says that the container is not used
again. Both last as long as the container: only a new `creation` starts
from 0 and false.

An instance without a row is `stopped`. `GET /api/agents/:id/instances`
gives each instance's state as `runtime`. A stop
([Agents](agents.md#http)) ends any of them. The orchestrator compares the
rows with this install's containers at startup and every minute
([Orchestrator](../architecture/orchestrator.md#instances-containers)).

### Resizing

A machine's pool gets its limits, CPU, memory and processes, each time a
container is created in it, before that container exists.

**A larger size** is saved at once, whatever the instances do. The next
container created gives its room to the pool. An idle instance stops at
once, a busy one when its generation ends, and each starts again within
the new size. A start that read the machine before the change does not
take the new limits from a container already created under them: the
containers of one pool are created one after the other, and each create
keeps the largest size one in the pool was created under.

**A smaller size**, fewer CPUs or less memory whatever the other does, is
saved only with the machine's pool empty (`MachinePools`,
`apps/orchestrator/src/generation/machine-pools.ts`):

1. The whole change is tried and undone. One refused whatever runs on the
   machine is refused here, and nothing stops: a name another machine has,
   a size below the minimum of an agent on it, or the refusal of an
   extension.
2. Every start of an instance on the machine, or with a container in its
   pool, waits. Those of agents that changed machine count while their
   container is still there.
3. While one of those instances generates, the change is refused, and
   nothing stops.
4. The others stop, as with **Stop**: their homes stay, and an open
   terminal or browser closes.
5. The size is written, and the starts that waited go on under it.

The size is written when each container is confirmed gone and the change
is still accepted. Once instances stop, it is refused only when a
container does not stop, the machine's host cannot be read, or something
changed meanwhile: an agent came to the machine, another change of the
machine was saved, or one of the checks of the first step no longer holds. The machine then
keeps its size, and the instances already stopped start again with their
next work.

So once a change of size returns, no container in the pool was created
under more than the machine's size, and no generation is cut short by the
change. One create escapes this: one whose answer was lost while the
server still worked on it, and which the server ends after the smaller
size is written. It gives the pool the larger limits again, which stay
until the next container is created there
([Instances' containers](../architecture/orchestrator.md#instances-containers)). An emptied pool can keep its larger limits until the next
container, which nothing uses: a limit reserves no CPU or memory, and the
next create lowers it first.

A change of the name or the disk cap stops nothing.

### The install

One Docker engine can run the containers of several installs. Each
install has an id, which its first start writes in its database (the
`install` table) and which stays the same through restarts, upgrades and
changes of any setting, `OPENSANDBOX_API_KEY` included. The orchestrator
lists, uses and removes only the containers labelled with it. A container
that names no install, from a version before the label, is this
install's when its `machine_id` is a machine of this database.

A copy of a database carries the id too. Two installs that start from
one backup on the same engine take each other's containers for their own:
before the first start of the copy, run `DELETE FROM install;` in it.

The copy then has an id of its own, and the machines and instances of the
first under the same ids. On one engine:

- Each install's machines have pools of their own, so neither changes the
  other's limits. The engine has to hold both.
- An instance runs in one install at a time, since its id is its
  container's identity at the sandbox server. While one install runs it,
  a start in the other is refused, `instance <id> is unavailable: a
  container of another install or worker holds its identity`, and leaves
  the container alone.
- Each install derives its own tokens for the command daemons, so neither
  reaches into the other's containers.

Give the copy a `STATE_ROOT` of its own: a home is stored under the ids
of its machine and its instance, which are the same in both.

### Idle timer

- After an instance's generation ends, or after its Browser or CLI tab
  starts its container, an idle timer of 5 minutes starts for the
  instance.
- A generation on the instance cancels the timer.
- Operator input on its proxied Browser or CLI view restarts it, at most
  once every 30 seconds.
- When the timer fires with the instance idle, the orchestrator removes
  the container and leaves the home in place. A pending wake-up of a run
  does not keep it up; the wake generation starts the container again
  ([Runs](runs.md#wake-ups)).
- On orchestrator startup, every running instance that does not generate
  gets the same timer.
