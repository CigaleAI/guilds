# Agent home

Every agent has a home: its own folder on its [machine](machines.md).
The home keeps what the agent builds up between runs: its
[scripts](scripts.md), its [browser](browser.md) profile and logins,
the repositories it picks, caches, and toolchains. The containers that
mount it come and go, but the home stays.

Every command an agent runs starts in its home. The operator reaches
the same folder from the agent's **CLI** tab, a terminal in the
instance's container. Each agent has a disk cap that bounds how large its home may
grow.

## Why it exists

An agent needs a place that survives between runs. An instance's
container stops when it is idle
([Machines](machines.md#an-instances-lifecycle)), so its files live in a
folder on the host that the container mounts. When the next run starts a
new container, the agent finds its files where it left them.

The disk cap keeps one agent from filling the machine's disk for the
others.

## How it works

### What the home holds

A machine has one folder on the host. Inside it, each instance made on
the machine has its own home, named after the instance's id, which is
the agent's id for its first instance. The instance's container mounts
that home alone, at `/home/<instance id>`. A home stays in the folder it
was made in when its agent changes machine.

The home holds:

- `scripts/`, the agent's [scripts](scripts.md) as files
- `shared/`, where `file_fetch` lands a shared file unless the agent
  names another place ([Files](files.md))
- `.browser/`, its Chrome profile, with its logins
  ([Browser](browser.md))
- `screenshots/latest.jpg`, the page `browser_screenshot` saved last
- `repos/`, a subscription agent's clones ([Code work](coding/index.md))
- `.runs/`, the logs of a subscription agent's harness turns, and,
  while a generation runs, the images attached to its run's messages
  ([Runs](runs.md#attachments))
- `.bash_history`, the CLI tab's shell history
- `.gitconfig`, caches, and toolchains

Runtime files that must stay out of every home, such as git tokens,
the terminal's token, and logs, live in a separate folder that goes
away with the container.

Two agents on one machine each keep their own home, secrets, Chrome
profile, logins, and tab. So they can hold two accounts on one site.
Neither reads the other's files
([Machines](machines.md#trust-between-agents)).

### The environment of every command

Every command the orchestrator runs for an agent runs in the agent's
home. Each command gets its own environment: the agent's home, its
ports, and every secret that reaches the agent
([Environment](#environment)). The container's own environment
carries none of them, only the token its command daemon requires. Commands run as root in the container.

The secrets are resolved at the start of each generation, from the
run's snapshot. A secret change reaches the agent's next generation.
A generation in progress keeps the values it started with. The agent
sees each secret's name and description in its
[State snapshot](system-prompt.md); the value stays in its commands'
environment.

### The disk cap

The orchestrator measures a home in its instance's running container and
stores its size:

- after each generation of the instance
- when a CLI or Browser tab on the instance closes
- before the instance stops

A machine's disk use is the sum of the homes it stores, as each was last
measured. A generation starts only while both are under their caps:

- the instance's home under the agent's own disk cap, which the host can
  lower further
- the homes of the machine that stores it under that machine's disk cap

When either is over, the instance's own home is measured again. When one
still is, the generation fails at start with `workspace.full`. The
operator frees space from the CLI tab of any agent whose home the machine
stores, or raises the cap. Space freed there counts for the other agents
once the tab closes, and for the agent itself at its next generation. A
measure that does not go through leaves the size stored before, and holds
up no stop.

The caps of the homes a machine stores reserve disk out of the machine's
cap ([Machine sizing](machines.md#machine-sizing)).

### The CLI tab

Every agent has a CLI tab: a root bash session in its home, on its
machine. It is not a capability, and no setting turns it off. This is
where the operator frees disk space, or logs a coding harness in
([Harnesses](coding/harnesses.md)).

### Files the orchestrator reads and writes

Some tools take a path in the home: Drive `create_file` and
`download_file_content`, Gmail `download_attachment`, Qonto
`upload_invoice`, `secret_store`, `file_put`, and `file_fetch`.
For those, the orchestrator opens the folder on the host directly.
It guards that access: a path must stay inside the home, and a link
cannot lead out of it ([Agent home files](#agent-home-files)).

### Instances

Each [instance](agents.md#instances) has a home of its own,
`/home/<instance id>`; the first instance's is `/home/<agent id>`.
Files, browser profile, harness logins and git tokens in one home are
not seen by another. A home is made when its instance's first run
starts, and removed with its instance.

## In the app

**CLI** tab, on every agent's inspector: nothing starts until
**Start the terminal** is clicked. That starts the instance and
embeds a bash session in the agent's home, `/home/<agent id>`, as
root, with `HOME` and the agent's port block set and no secret values.
The instance stays up for 5 minutes after the last input on it.

When the connection drops while the instance runs, the terminal
reconnects on its own. When the instance has stopped, the terminal
shows **Connection Closed** and stays closed: reconnecting does not
start it. **Restart the terminal**, next to the status, starts it and
opens a fresh session.

**Usage** tab: the disk the agent's home uses against its cap, as
last measured, and the disk of the machine that
stores it against that machine's cap ([Usage](usage.md)).

**Disk**, under the machine picker in the create dialog and in the
agent's Settings, Machine section ([Machines](machines.md#the-machine-picker)):

- **Max disk** sets the agent's disk cap. It sits over the reserved-disk
  bar of the machine that stores the agent's homes, the chosen one for a
  new agent: what the other agents' caps reserve of that machine's disk
  cap, and what this agent's cap adds.
- A line under the bar gives the total and its share. It names the
  room the other agents' caps leave unreserved as the safe amount, and
  the disk free now as last measured, or says that disk is measured
  after a generation.
- In the create dialog, Max disk starts at 10240 MiB, or at the
  unreserved room when that is smaller but still at least 1 GiB. It
  follows the chosen machine until the operator types a value.
- Past the unreserved room the app still saves. It warns that the
  machine's disk may fill before this agent reaches its own cap, and
  says to lower Max disk to the unreserved room, when there is any, to
  pick another machine for a new agent, or to raise the machine's disk
  cap.
- In Settings, the agent's own saved cap is left out of what the
  other agents reserve, and Max disk keeps the saved value. Choosing
  another machine changes nothing here: the homes stay.

## Rules and limits

| Rule | Value or behaviour |
| --- | --- |
| Home | `/home/<agent id>` in the container; kept on the host across containers |
| Agent disk cap | 10240 MiB by default; never above the host's cap (10240 MiB by default) |
| Over the cap | the next generation fails at start with `workspace.full` |
| Measured | after each generation, when a CLI or Browser tab closes, before a stop, and again before a generation when a stored size was over |
| CLI tab | on every agent; root shell in the home; no secret values |
| Instance started from the CLI tab | stays up 5 minutes after the last input |
| Secrets in commands | resolved at generation start; a change reaches the next generation |
| Paths for host-side tools | must stay inside the home; links refused on write |

## Reference

### Paths

| What | Path |
| --- | --- |
| The machine's folder on the host | `WORKSPACE_ROOT/<machine id>` |
| An instance's home on the host | `WORKSPACE_ROOT/<machine id>/<instance id>`, under the machine it was made on (`home_machine_id` of its instance) |
| An instance's home in its container | `/home/<instance id>` |
| Runtime files (git tokens, the terminal's token, logs) | `/run/guilds/<instance id>/`, which goes with the container |

A home belongs to an agent's instance. Every agent has a primary
instance whose id is the agent id, so the paths above hold for it
unchanged. Another instance of the same agent has a container, a home
and a runtime folder of its own, named by its instance id (`inst_…`), with its own harness logins and its own disk count.

### Environment

Every command the orchestrator runs for an agent (the code helper, the harness helper, `script_run`, the browser tools,
maintenance) runs in the agent's home and carries in its own
environment:

- `HOME` and `GUILDS_AGENT_HOME`, the agent's home
- `PORT`, `20000`, the first port of the block for the agent's own
  servers, and `GUILDS_PORTS`, the whole block (`20000` to `20099`)
- every secret that reaches the agent, as a variable named after the
  secret, and each of the agent's secret aliases, holding the value
  of the secret it names ([Secrets](secrets.md))

MCP token payloads never enter that environment. They only join run
redaction. Commands run as root in the instance's container.

### `max_workspace_mib`

`max_workspace_mib` is an agent config key: how large this agent's
home may grow, in MiB. It is a positive integer up to 2147483647. The stored default is
10240 (10 GiB).

- The size of an instance's home is stored on the instance each time it is
  measured ([The disk cap](#the-disk-cap)). Measures of one home can
  overlap, as when two tabs on it close: a measure that ends after one
  begun later was stored is dropped. A stop waits 30 seconds for it at
  most; one that ends later than that is stored by the same rule. A machine's `workspace_mib` is the sum of
  the homes it stores, and an agent's the sum of its own.
- The effective cap is the agent's `max_workspace_mib`, and never
  above the host's `WORKSPACE_MAX_MIB` (default 10240).
- At generation start, when the home's or the machine's stored size is
  above its cap, the home is measured again and stored. Above the effective cap, or with the machine above its
  own `max_workspace_mib`, the generation fails with `workspace.full`
  ("… holds N MiB, above the N MiB limit; free space from the CLI
  tab") until the operator frees space or raises the cap. A failed
  measurement fails the generation with `workspace.measure`.
- `GET /api/agents/:id/usage` returns `workspace_mib` and
  `max_workspace_mib` for the agent, and `machine`, the one that
  stores its homes, with its `id`,
  `name`, `workspace_mib`, and `max_workspace_mib`. A size is null
  before the first measurement.

### CLI

| Route | What it does |
| --- | --- |
| `POST /api/agents/:id/cli` | starts the agent's instance and its terminal; `{ "status": "ready" }` |
| `/api/agents/:id/cli/tty` and `/api/agents/:id/cli/tty/*` | proxies ttyd's page and WebSocket, every HTTP method |

The orchestrator runs
`agent-cli-start <instance id> <terminal port> <first port> <last port>`
in the container. The helper starts ttyd on port `7700` with bash in the
agent's home, or finds it already answering, and prints the secret
path segment it serves under. The segment is random per container and kept
under `/run/guilds/<instance id>/`.

ttyd answers only under `/t/<secret>` and returns 404 elsewhere, for
the WebSocket too.

The orchestrator proxies ttyd's page and WebSocket at
`/api/agents/:id/cli/tty/*` and prepends that segment to every
upstream path. The instance's id finds its container. The sandbox host's proxy drops `Authorization`, so a header
cannot carry the segment. The port refuses anything that did not come
through the proxy. Operator input on the proxied view restarts the
instance's idle timer, at most once every 30 seconds
([Machines](machines.md#idle-timer)).

The shell runs as root with `HOME`, `GUILDS_AGENT_HOME`, `PORT`, and
`GUILDS_PORTS` set for the agent, `HISTFILE` at `.bash_history` in
the home, and no secret values. Every agent
has the CLI tab and the CLI API; no config key turns them off.

### Agent home files

Tools that take a path in the home (Drive `create_file` and
`download_file_content`, Gmail `download_attachment`, Qonto
`upload_invoice`, `secret_store`, `file_put`, and `file_fetch`) open
the folder on the orchestrator's host directly. A link there
resolves against the orchestrator's own filesystem. `readAgentFile`
and `writeAgentFile` in `apps/orchestrator/src/lib/agent-file.ts` are
the only way in:

- A path is `/home/<agent id>/...` or relative to it, and must stay
  inside the folder.
- A read follows every link, requires the result to stay in the
  folder and be a regular file (not a folder, FIFO, or device), then
  opens it without following a link and without blocking, and
  requires the opened file to be the one checked. A file over the
  tool's size limit is refused.
- A write accepts no link anywhere on the path: each existing folder
  must be a real folder in the home, missing folders are created
  one at a time, and the file is created or replaced without
  following a link at its name.

The sandbox helpers never take this path. They run inside the
container, so a link resolves there
([Process](coding/harnesses.md#process)).
