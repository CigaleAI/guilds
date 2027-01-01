# Deployment and trust boundary

One Node process is the control plane. It serves the operator app.
It owns every run. It is the only process that talks to the model
providers, OpenSandbox, and PostgreSQL.

Agent code runs in OpenSandbox containers built from `runtime/`, one
per instance of an agent. The containers of one machine of an
organisation share its CPU and memory. Each machine has a persistent
directory on the host, with the homes made on it. Durable application state is PostgreSQL.

How the process works inside is [Orchestrator](orchestrator.md).
Where each module lives is the [Code map](code-map.md).

## Process model

One Node process (`apps/orchestrator`) owns HTTP, generation,
tools, MCP, OAuth, Studio, Builder, and recipes:

- one HTTP server
- one in-memory generation registry (at most one generation per agent)
- one schedule ticker
- one group dispatcher per active guild
- one in-process event bus
- process-local notes, script-catalog, and lifecycle mutexes
- organisation admission for ordinary runs, Studio, and Builder together

The service runs as one process: no Node cluster mode and no
Compose replicas. Locks, generation tasks, dispatch, and
cancellation are process-local. Artifact writes use PostgreSQL
transactions.

Identity resolution is one module behind `AUTH_MODE`:

- `compat-cookie` (whoever reaches the port)
- `trusted-header` (the email an authenticating proxy sends)

An extension built on core may add a mode of its own with an identity
provider for it ([Extension points](extension-points.md)).
Cross-organisation and non-member access returns 404.

## State on disk

`STATE_ROOT` is one absolute host path. `./setup.sh` sets it to
`.state` in the checkout when `.env` names none. `make` uses `.state`
under the directory it runs in, unless the environment sets
`STATE_ROOT`, and passes it to Compose. The path is on a Unix
filesystem: `./setup.sh` tries ownership, permissions, links, and
reading back a written file from a container, and refuses a path
where one fails. It holds the host-side trees:

- `workspaces/`: the **sandbox** tree: one directory per machine id,
  with the homes made on it (`workspaces/<machine id>/<instance id>`), each
  bind-mounted alone at `/home/<instance id>` in its instance's container. A home holds packages and
  scratch, materialised `scripts/` (canonical source is the agent's
  `script` artifact rows), and `.browser/` for the
  Chromium profile. OpenSandbox may mount only this prefix
  (`allowed_host_paths`).
- `postgres/`: the Compose Postgres data directory.
- `opensandbox/`: the OpenSandbox server's SQLite lifecycle store.
- `notes/`: `NOTES_ROOT`. The file tree of `NotesStore`
  (`src/notes/store.ts`): a folder per organisation, guild, and
  agent, by slug and name, which a rename moves and a deletion
  removes. The artifact store and `schedules.instruction` are
  canonical. The tree is required to exist at boot.
- `attachments/`: `ATTACHMENTS_ROOT`. Chat images, one file per
  attachment under its organisation's directory.
- `connectors/`: `CONNECTORS_ROOT`. The code of registry connectors
  installed with adapter code
  ([Connector registry](../tools-and-connectors/connector-registry.md)).

The path is absolute because OpenSandbox bind-mounts each machine
directory by that same path. `./setup.sh` writes the path into `.env`
and creates the trees. `make state` creates them too.

Notes, files, collection records, `memory`, and scripts are artifact
rows.
`prompt` is a column on the agent. Display paths are the unique
reference
([Artifacts](../concepts/artifacts.md#display-paths)):

```text
org/<org_id>/agents/<agent_id>/prompt.md
org/<org_id>/agents/<agent_id>/memory.md
org/<org_id>/agents/<agent_id>/history-archive/<stamp>-<source>.md
org/<org_id>/agents/<agent_id>/scripts/<name>
org/<org_id>/<note>.md
org/<org_id>/files/<name>
org/<org_id>/collections/<name>
org/<org_id>/collections/<name>/<id>
```

The Host Finder lists notes over HTTP. A laptop or phone sees
current Markdown. Scripts appear on the agent's State Scripts view,
not in Files. Collection records appear on the Tables page.
Agents never mount artifact rows. Orchestrator tools read and write
them.

Shared standing identity is `system.md` in `TEMPLATES_ROOT`
(`apps/orchestrator/src/prompts/` by default). The agent's home on
its machine is its own. Deleting an agent removes that home, so
durable findings have to be in the artifact store first.

Homes are id-keyed so a reused name gets a fresh home. Display paths
use organisation, guild, and agent ids for the same reason.

## Compose stacks and images

| Target | Files | Services |
| --- | --- | --- |
| `docker compose up` | `docker-compose.yml` | postgres, opensandbox, orchestrator on the core image: the stack as shipped ([Install](../getting-started/install.md)). Only the orchestrator is published: the operator app on `127.0.0.1:${ORCHESTRATOR_PORT}`, 8080 by default, and the MCP listener on `${HARNESS_MCP_PUBLISH}:${HARNESS_MCP_PORT}` ([The MCP listener](#the-mcp-listener)) |
| `make up` (dev) | `docker-compose.dev.yml` = `docker-compose.yml` + `docker-compose.watch.yml` | The same three, with the development overlay |

The OpenSandbox service mounts the Docker socket. Sandboxes are
containers it starts beside the stack, on
[a network of their own](#the-sandboxes-network).

Ports:

- the orchestrator listens on 8080 in its container, published on
  loopback at `ORCHESTRATOR_PORT`
- its MCP listener listens on `HARNESS_MCP_PORT`, 8090 by default, in
  its container, published at `HARNESS_MCP_PUBLISH` on the same port
- the OpenSandbox server listens on 8080 inside the Compose network
  only (`OPENSANDBOX_URL` is `http://opensandbox:8080`)
- PostgreSQL listens on 5432 inside the Compose network; the
  development overlay publishes it on loopback
- `make dev` serves the operator app's Vite server on 5173, on
  loopback
- each agent's browser, terminal, and own servers use fixed
  ports of its instance's container
  ([Display and ports](../concepts/machines.md#display-and-ports))

### The sandboxes' network

OpenSandbox starts every sandbox on the Docker network
`SANDBOX_NETWORK` names. Empty, it is `<Compose project>_sandboxes`,
`guilds_sandboxes` on a box, a bridge network `docker-compose.yml`
defines with `com.docker.network.bridge.enable_icc` set to `false`:
Docker drops what one container on it sends to another's address.

| From a sandbox to | Reached |
| --- | --- |
| Another sandbox's address on the network | No. On a network that lets containers connect, yes |
| The OpenSandbox server's address on the network | No |
| A port published on an address of the host that containers reach, the MCP listener's among them | Yes |
| Another sandbox's command daemon, through the port of the host OpenSandbox publishes it on | The port answers; the daemon refuses a request without that sandbox's token ([SEC-112](security-register.md#sec-112--a-sandbox-could-run-commands-in-another-sandbox-through-its-command-daemon)) |
| The internet | Yes |

Compose creates the network before it starts the OpenSandbox server,
which is attached to it and to the stack's default network. The server
reaches a sandbox through the ports published on the host
(`host_ip = "host.docker.internal"`), not at its address on the
network. `docker compose down` removes the network once no sandbox runs
on it. With one running, it says `Resource is still in use` and leaves
the network, and the next start uses it again.

A deployment sets `SANDBOX_NETWORK` to run its sandboxes on a network
it manages, such as `bridge`, Docker's default bridge, when its
firewall rules name `docker0`. Sandboxes on such a network connect to
each other's addresses, and so to each other's noVNC and DevTools relay,
unless those rules drop it
([SEC-113](security-register.md#sec-113--a-sandbox-can-drive-the-browsers-of-another-sandbox-on-its-bridge)).

### The MCP listener

A subscription agent's harness calls its Guilds tools on the
orchestrator's MCP server, a listener apart from the operator app
([Orchestrator](orchestrator.md#the-mcp-listener)). The listener's port
is published where a container on a bridge network, the sandboxes' or
Docker's default one, reaches the host, and no wider:

| Engine | `HARNESS_MCP_PUBLISH` | `HARNESS_MCP_SANDBOX_HOST` | Why |
| --- | --- | --- | --- |
| Docker Desktop | `127.0.0.1` | `host.docker.internal` | Every container resolves `host.docker.internal` to the host, and Docker Desktop forwards it to the host's loopback. Docker Desktop cannot publish on a bridge's gateway, an address of its VM |
| Linux | the default bridge's gateway, `172.17.0.1` unless the daemon sets another | the same address | A container on any bridge network reaches the host's own addresses, and this is one: the address of the host's `docker0`, not of an interface other hosts route to. It exists before the stack starts, whichever network sandboxes run on. A port published on `127.0.0.1` is out of a container's reach, and a container OpenSandbox starts has no `host.docker.internal` |

`./setup.sh` writes both for the engine it finds. On a Linux engine
every container on the host reaches the gateway's port, those on
other bridge networks included; on Docker Desktop every container
does, through `host.docker.internal`. A request there needs a
running generation's token. A deployment whose sandboxes reach the
orchestrator another way, behind a firewall of its own, sets
`HARNESS_MCP_URL` and publishes the port there
([Configure](../operations/configure.md#reaching-the-mcp-server-from-a-sandbox)).

On a Linux engine a sandbox does not reach the operator app's port at
that address: it is published on loopback alone. On Docker Desktop
`host.docker.internal` reaches every port published on the host's
loopback, the operator app's included
([SEC-63](security-register.md#sec-63--on-docker-desktop-every-sandbox-reaches-the-operator-app)).
`scripts/smoke-core-stack.sh` checks both from a container on the
sandboxes' network.

`./setup.sh` builds two images on the host (`scripts/images.sh`):

- the OpenSandbox server from its pinned commit with
  `scripts/opensandbox-server.patch` applied
  (`guilds-opensandbox-server`), tagged with the first eight characters
  of the commit and of the patch's git hash, built once per tag
- `agent-runtime:0.4`, which every instance runs, from `runtime/`,
  rebuilt from Docker's cache each time

The patch adds to the server, on the Docker runtime:

- `opensandbox.extensions.sandbox-id`, a create request's extension
  that sets the sandbox's id: a letter or digit, then letters, digits,
  `_`, and `-`, 64 at most. The container is named `sandbox-<id>`. A
  create whose id is taken is a 409 with the code
  `DOCKER::SANDBOX_ALREADY_EXISTS`
- `opensandbox.extensions.resource-pool` and its limits, which create
  the container in a [resource pool](#resource-pools)
- `X-Sandbox-If-Labels`, a delete request's header that names, as a JSON
  object, the labels the container must carry, `null` for one it must
  not. The server reads the container once, compares, and removes that
  same container by its engine id. When a label differs the delete is a
  412 with the code `DOCKER::SANDBOX_LABELS_DIFFER`, and nothing is
  removed
- one published port per container: the command daemon's

`docker-compose.yml` names the image by its tag, and
`scripts/images.sh opensandbox-image` prints it.

The runtime's build arguments choose what it carries. `BROWSER` is
`chrome` by default: Google Chrome on amd64, and Debian's Chromium
on arm64, where Google publishes no Chrome. `chromium` keeps
Debian's Chromium everywhere. `HARNESSES` names the proprietary coding
harnesses it installs, `claude-code cursor antigravity` by default.
Codex is always installed. Each tool's version is a build argument
of its own (`CODEX_VERSION`, `CLAUDE_CODE_VERSION`, `CURSOR_VERSION`,
`ANTIGRAVITY_VERSION`, `NODE_VERSION`, `GH_VERSION`, `MISE_VERSION`,
`TTYD_VERSION`, `GOST_VERSION`). `SANDBOX_IMAGE` in `.env` names
another runtime image.

The orchestrator service runs the core image
(`apps/orchestrator/Dockerfile`, `guilds-orchestrator:local`, or
`ORCHESTRATOR_IMAGE`). `docker-compose.yml` builds it from the
checkout, and `make core-image` builds it alone. A `web` stage
builds `apps/web` and Storybook. The final stage copies `src`,
`scripts`, `drizzle`, `drizzle.config.ts`, and that build, and runs
`node` as PID 1 so a SIGTERM reaches the server.

A version tag publishes the orchestrator, runtime, and patched OpenSandbox
server images on ghcr.io (`.github/workflows/images.yml`), for amd64
and arm64. That runtime is built with `BROWSER=chromium` and
`HARNESSES` empty: it carries Chromium and none of the proprietary
coding harnesses.

The extending repository's image is this Dockerfile built in its
workspace, plus its own package
([Extension points](extension-points.md)).

Core reaches sandboxes through one
[`RunSandboxes`](../../apps/orchestrator/src/sandbox/index.ts)
manager on `OPENSANDBOX_URL`. An extension can supply a provider of
its own.

The sandbox profile is the `opensandbox-config` in
`docker-compose.yml`:

- the Docker runtime on [the sandboxes' network](#the-sandboxes-network),
  with `opensandbox/execd:v1.1.0` as the command daemon. The daemon
  listens on container port 44772, published on a port of every host
  address the engine picks. It answers 401 to a request without its
  container's token
  ([The command daemon](orchestrator.md#the-command-daemon))
- host mounts limited to `STATE_ROOT/workspaces`
  (`allowed_host_paths`)
- one sandbox per agent instance, which mounts its home alone, and one
  persistent directory per machine, with the homes made on it
- dropped capabilities (`AUDIT_WRITE`, `MKNOD`, `NET_ADMIN`,
  `NET_RAW`, `SYS_ADMIN`, `SYS_MODULE`, `SYS_PTRACE`, `SYS_TIME`,
  `SYS_TTY_CONFIG`)
- `no_new_privileges`
- `pids_limit` 4096
- CPU and memory limits per sandbox, the instance's ceiling, inside its
  machine's [resource pool](#resource-pools)

### Resource pools

A resource pool is a cgroup on the Docker host that caps the containers
in it together. Each container keeps its own limits inside the pool's.
When the pool reaches its memory limit, the kernel kills an agent's
process in one of its containers, and the containers stay up while there
is one to kill
([Which process is ended](orchestrator.md#which-process-is-ended)).

A create request names the pool and its limits in its extensions:

| Extension | Value |
| --- | --- |
| `opensandbox.extensions.resource-pool` | The pool's name: a letter or digit, then letters, digits, and `_`, 64 at most |
| `opensandbox.extensions.resource-pool-memory-mib` | Memory in MiB. Swap is 0 where the host accounts for it |
| `opensandbox.extensions.resource-pool-cpu-millis` | CPU in thousandths of one, 10 at least |
| `opensandbox.extensions.resource-pool-pids` | Processes and threads |

The limits come together, with the pool's name. A value of another form,
or a limit without the others, is a 400. A name without limits puts the
container in the pool and leaves the pool's limits as they are: none, on
a pool nothing gave limits to.

Before it creates the container, the server creates the pool or changes
its limits to the request's, reads back what the kernel reports, and
compares. The new limits hold at once for the containers already in the
pool. When they are not in place, the create is a 500 with the code
`DOCKER::RESOURCE_POOL_FAILED`, and no container is created. Of two
creates at once that give one pool different limits, one may be refused
this way.

The server sets the limits from a privileged container of its own image,
which it starts through the Docker socket with the host's processes and
cgroups in view, and removes when it ends
([SEC-114](security-register.md#sec-114--the-sandbox-server-runs-a-privileged-container-on-the-host-to-set-a-pools-limits)).
It needs the server in a container whose hostname Docker set, and cgroup
v2 on the host: without it every create is that 500, so no instance
starts, and `./setup.sh` refuses such a host. What the container does depends on Docker's cgroup
driver:

| Driver | The pool | How its limits are set |
| --- | --- | --- |
| `systemd` | `opensandbox_<name>.slice` | The host's `systemctl` starts the slice, then `systemctl set-property --runtime` |
| `cgroupfs` | `/opensandbox_<name>` | Writes to the cgroup's files under `/sys/fs/cgroup` |

A pool stays after its last container, and a host restart removes it.
An empty one holds about 0.1 MiB of kernel memory. The next create in
the pool gives it its limits again.

### Development overlay

`docker-compose.watch.yml` adds what the shipped file leaves out.

It publishes Postgres at `127.0.0.1:5432`. It bind-mounts `src/`,
`scripts/`, and `drizzle/` into the orchestrator container. `tsx
watch` restarts the orchestrator when its source or a migration
changes, and boot applies a new migration.

It also accepts the all-zero master key the Makefile gives a
development stack (`ALLOW_ZERO_MASTER_KEY=1`). The shipped stack
refuses that key ([SEC-14](security-register.md)).

The image carries the web app's build as of the last `make up` and
serves it at the site root.

`make dev` brings the stack up and runs the app's Vite server on
`127.0.0.1:5173`. The Vite server reloads the UI in place on every
edit. It proxies `/api`, `/avatars`, and `/health`, WebSockets
included, to the orchestrator at `127.0.0.1:8080`.

## Trust boundary

### Network and identity

The stack listens on loopback and does not authenticate. Whoever
reaches the port is the operator. A box reached from elsewhere sits
behind the operator's own gate. `trusted-header` takes each person's
identity from that proxy
([Remote access](../operations/remote-access.md)). An extension may
supply its own identity provider.

The orchestrator serves a request only for a loopback host or the
host of `PUBLIC_BASE_URL`. It takes a state change or a WebSocket
only from a page on it ([SEC-15](security-register.md)).

Each `user` group message snapshots the current identity's name.

### Configuration and prompts

The UI configures users, guilds, agents, secrets, connections, and
bindings.

The PostgreSQL artifact store is the prompt, memory, note,
collection, and script store. The Host Finder reads it and writes
Markdown. Agents write notes, records, memory, and scripts, not
`prompt`.

The orchestrator hydrates Markdown from the `system.md` template,
`agents.prompt`, and the `memory` artifact. Agent homes contain no
executable prompt code.

A run sends its complete history on every model call. Context is
append-only during a run. Tool calls execute sequentially inside a
generation. Schedule wake-ups are one-shot runs started by the
in-process ticker.

### Machines and homes

Docker containers share the host kernel. On the default
`SANDBOX_NETWORK`, sandboxes cannot connect to each other's addresses
([The sandboxes' network](#the-sandboxes-network)). They have egress
to the public internet. Sandbox egress and the
orchestrator share the host's NAT.

An agent has artifact rows in PostgreSQL and one persistent home per
instance. An instance runs its commands as root in a container of its
own, which mounts its home alone, so agents on one machine share its CPU
and memory, and no files or processes. A machine never spans organisations
([Trust between agents](../concepts/machines.md#trust-between-agents)).

A container's noVNC and DevTools relay ports take no credential. The
default sandboxes' network keeps other containers from reaching them;
one that lets containers connect does not
([SEC-113](security-register.md#sec-113--a-sandbox-can-drive-the-browsers-of-another-sandbox-on-its-bridge)).

An instance's container stops after 5 idle minutes. It is recreated on
the instance's next generation, or when an operator opens its Browser or
CLI tab.

The CLI tab is a root shell in that container for any operator of the
agent. It carries no secret values, but can read those of a command
running there. Its port answers only under a path segment that is random
per container and that only the orchestrator's proxy knows.

The home is also a folder on the orchestrator's host. Tools that
take a path in it have the orchestrator open it directly, only
through the home file rules
([Agent home files](../concepts/agent-home.md#agent-home-files)). A
link the agent planted cannot point the orchestrator at its own
files. The check-then-open race that remains is SEC-3 in the
[security register](security-register.md).

### Subscription agents

A subscription agent's turn runs `guilds-harness` in the container,
which starts the harness CLI there. The CLI runs any command in
the container as root with open egress. The harness runs on the operator's subscription
token or on a login stored in the agent's home. An organisation
model key never reaches it. The sandbox helpers run inside the
container and never open a path in its home from the orchestrator
([Process](../concepts/coding/harnesses.md#process)).

A subscription agent's repository tokens sit in `/run/guilds/<instance id>/`,
outside every home: GitHub installation tokens, and the values of the
secrets that hold its repositories' access tokens. They are readable
by any process in its instance's container, whichever command started it: a GitHub
token for its hour, an access token until the operator revokes it on
its host. The App's private key and the installation ids stay in the
orchestrator.

### Artifacts

Authorization over the artifact store is:

- the application store
- the access lists of notes, files, and collections (`artifact_access`: rows
  for the organisation, a guild, or an agent; the agent's own row
  wins and may be `none`, otherwise the better of its guild's and the
  organisation's row; no row is no access)

There is no row-level security on those tables.

Note and file tools see the notes and files whose access list reaches
the agent, and write only under `write`. Record tools see the collections whose access list
reaches the agent, and write only under `write`. A guild row or the
organisation row covers agents created after it was written.

No agent tool reads the memory archive (`memory_revisions`). Only
the operator sees previous versions. `memory_write` replaces that
agent's `memory` row.

Script tools read and write that agent's `script` artifacts. They
materialise `scripts/` in the agent's home for execution.

### Secrets

Exact-value redaction protects known secret strings. It covers every
value in the run's environment, connection credentials, and a value
`secret_store` saved, from that call on in its generation. A value
the model already saw stays in earlier history. Transformed,
encoded, or split forms are inside the agent trust boundary.

Secrets reach an agent's commands as environment variables on each
command, never in the container's environment. A secret reaches
every agent its access names. Organisation-wide is every agent in
the organisation. A guild grant is every agent in that guild. Any
process in those agents' containers can read it while their commands
run, and send it.

Every organisation member reads each secret's name, description, and
access, never its value. Grants inside guilds a member cannot see
read as a private guild.

An agent writes secrets only through `secret_store`. The value comes
from a regular file inside its home reached without a link out of
it. The secret is granted to itself. At most 20 per agent. The agent
cannot read a value back, delete a secret, or change who gets it.

`secret_request` text is the agent's own and its card says so. The
operator's value goes to the secrets API, never into the transcript.

### Connectors

Remote MCP servers and adapters run in the orchestrator. Connect
tokens never enter the sandbox. Encryption uses one master key. A
subscription agent's harness calls its connector tools through the
orchestrator's MCP server: the token of its running generation, a file
in its container and, on Codex, a variable of the CLI's process, reaches
them, never the login's credential
([SEC-64](security-register.md#sec-64--a-subscription-agents-mcp-token-lets-any-process-in-its-container-call-its-guilds-tools)).

Official tool HTTP leaves the orchestrator. It goes through
`ADAPTER_PROXY_URL` when it is set and direct otherwise.

An instance key that serves a connector's platform login (Tavily web
search) stays out of the sandbox, as do these login keys:

- CoinGecko
- Alchemy
- X
- TwitterAPI.io
- Qonto
- DexPaprika
- Koyeb
- a registry connector's login

Guild-shared connections are shared agency. Every inheriting member
acts as that account.

Prompt Studio calls a connection's tools only after the operator
grants that login to the session, and only read-only tools.
