# Maintain

This page is for the box in day-to-day use. It covers what runs,
where the state lives, updates, backups, disk space, logs, and what
each error message means.

## What runs

The stack is three containers.

| Service | Role | Published |
|---|---|---|
| `orchestrator` | The server and the operator app | `127.0.0.1:8080` (`ORCHESTRATOR_PORT`) |
| `postgres` | The database | No |
| `opensandbox` | Starts and stops agents' containers through the Docker socket | No |

Only the orchestrator is reachable from outside Docker, and only on
this host. Agents run on their organisation's machines, each instance
in a sandbox container of its own that shares its machine's CPU and memory
([Machines](../concepts/machines.md)). Sandboxes
can reach the public internet. They run on a Docker network of their
own, `guilds_sandboxes` unless `SANDBOX_NETWORK` names another, where
they cannot connect to each other's addresses ([Deployment](../architecture/deployment.md#the-sandboxes-network)).

## The agent image

Every agent instance runs `agent-runtime:0.4` (`SANDBOX_IMAGE`). It has a
browser and the coding toolchains. `./setup.sh` builds it from
`runtime/` with two build arguments at their defaults:

| Argument | Default | Other value |
|---|---|---|
| `BROWSER` | `chrome`: Google Chrome on amd64, Debian's Chromium on arm64 | `chromium`: Debian's Chromium on every platform |
| `HARNESSES` | `claude-code cursor antigravity` | Any subset of those three. Codex is always installed. Empty leaves Codex as the one harness |

To build it another way, run `docker build` yourself:

```text
docker build --build-arg BROWSER=chromium --build-arg HARNESSES= --tag agent-runtime:0.4 runtime/
```

`./setup.sh` rebuilds `agent-runtime:0.4` with the defaults on every
run, the update included. After it, build your own image again, or
give it another tag and name that tag in `SANDBOX_IMAGE`.

A run of a subscription agent on a harness the image lacks fails at
start with an error that names the missing harness.
[Harnesses](../concepts/coding/harnesses.md#harnesses-in-the-image)
explains which harnesses an image carries.

## Where the state lives

`STATE_ROOT` in `.env` is an absolute path on this host. The
stack keeps everything under it. Each directory is mounted into the
container that uses it. The stack creates no named Docker volume.
The path is on a Unix filesystem, such as APFS or ext4: PostgreSQL
and the machines need ownership, permissions, and links under it.

| Tree | Holds |
|---|---|
| `postgres/` | The PostgreSQL data directory: every table |
| `opensandbox/` | The sandbox server's SQLite lifecycle store |
| `workspaces/` | One directory per machine, with the homes made on it: `workspaces/<machine id>/<instance id>`, each mounted alone at `/home/<instance id>` in its instance's container. Scripts, the browser profile, and a subscription agent's repositories live there |
| `notes/` | The file tree of the notes store (`NOTES_ROOT`). The server requires it at boot. Notes themselves are rows in PostgreSQL |
| `attachments/` | Chat images, one file per attachment |
| `connectors/` | The adapter code of registry connectors installed under the code tier (`CONNECTORS_ROOT`) ([Connector registry](../tools-and-connectors/connector-registry.md#code-tier)) |

The path must be absolute because the sandbox server mounts each
home by that same path.

Everything the box knows is this tree plus `.env`.

## Update

Read the [changelog](../../CHANGELOG.md) entry of each version
between the box's and the one it moves to. Each says whether it is
breaking and gives its upgrade steps
([Versions](../CONTRIBUTING.md#versions)).

| Version | Do |
| --- | --- |
| Not breaking | The commands below |
| Breaking | [Back up](#back-up), then follow the **Upgrade** steps of that version's entry, which say what to do before and after the commands below |

The update commands:

```text
git pull
./setup.sh
docker compose up --detach --wait --build
```

`./setup.sh` keeps every value already in `.env`. It rebuilds the
agent image, so a change under `runtime/` reaches the next container. `--build` rebuilds the orchestrator image from the
checkout.

The server applies new database migrations at boot, before it
listens ([Orchestrator](../architecture/orchestrator.md)).

## Move running instances to another network

An instance's container stays on the Docker network it was created on. It
moves when it is next created: after 5 idle minutes, or after a
**Stop**. To move every instance at once after the sandboxes' network
changed, remove the containers. This ends what agents are doing in them.
Their homes stay, and an instance's next work starts a new container:

```text
docker ps --quiet --filter label=opensandbox.io/id | xargs -r docker rm --force
```

This removes the sandboxes of every OpenSandbox server on the host.

## Back up

PostgreSQL holds notes, records, memory, scripts, runs, and every
credential. Credentials are encrypted with the key in `.env`.
`workspaces/` holds what agents wrote to disk. `attachments/` holds
uploaded images.

Stop the stack, then copy `STATE_ROOT`:

```text
docker compose stop
```

Or dump the database while the stack runs:

```text
docker compose exec -T postgres pg_dump -U agent_platform -Fc agent_platform > guilds.dump
```

Keep `.env` with the backup. Without it, the credentials in the
backup cannot be decrypted.

## Restore

Stop the stack. Put the copy of `STATE_ROOT` back in place, with the
`.env` it was made under. Then start the stack:

```text
docker compose up --detach --wait
```

To load a dump instead, restore it into a new, empty database next to
the current one, and switch over only when the restore succeeded. The
current database stays as it is until then, so a missing, unreadable,
or broken dump changes nothing. Run the block as one script: `set -e`
stops it at the first failing step, before the switch and before the
orchestrator starts again.

```text
set -eu
docker compose stop orchestrator
# Fails on a missing or unreadable file, before any database changes.
docker compose exec -T postgres pg_restore --list < guilds.dump > /dev/null
docker compose exec -T postgres dropdb -U agent_platform --if-exists agent_platform_restore
docker compose exec -T postgres createdb -U agent_platform agent_platform_restore
docker compose exec -T postgres pg_restore -U agent_platform -d agent_platform_restore \
  --exit-on-error --single-transaction --no-owner < guilds.dump
# Check the restored data before the switch.
docker compose exec -T postgres psql -U agent_platform -d agent_platform_restore \
  -v ON_ERROR_STOP=1 -c 'select count(*) as agents from agents'
# Switch in one transaction: both renames happen, or neither.
docker compose exec -T postgres psql -U agent_platform -d postgres -v ON_ERROR_STOP=1 \
  -c 'begin; alter database agent_platform rename to agent_platform_before_restore; alter database agent_platform_restore rename to agent_platform; commit;'
docker compose start orchestrator
```

If a step before the switch fails, including the switch itself, the
script stops with the orchestrator stopped and `agent_platform`
untouched. Fix the dump, or start the orchestrator again on the current
database with `docker compose start orchestrator`. Any partial
`agent_platform_restore` is dropped by the next attempt. The switch
fails, and changes nothing, while an `agent_platform_before_restore`
from an earlier restore still exists: drop that one first.

Once the switch has committed, `agent_platform` holds the restored data
and the original is already `agent_platform_before_restore`. If the
last step fails then, the orchestrator does not start on either
database: start it on the restored data again with
`docker compose start orchestrator`, or go back to the original with
the swap below.

The database from before the restore stays as
`agent_platform_before_restore`. Once the orchestrator runs well on the
restored data, drop it:

```text
docker compose exec -T postgres dropdb -U agent_platform agent_platform_before_restore
```

To go back to it instead, stop the orchestrator and swap the names.
Run this block as one script too: `set -e` stops it before the
orchestrator starts if the swap fails.

```text
set -eu
docker compose stop orchestrator
docker compose exec -T postgres psql -U agent_platform -d postgres -v ON_ERROR_STOP=1 \
  -c 'begin; alter database agent_platform rename to agent_platform_failed_restore; alter database agent_platform_before_restore rename to agent_platform; commit;'
docker compose start orchestrator
```

The swap fails, and changes nothing, while an
`agent_platform_failed_restore` from an earlier swap still exists. The
script then stops with the orchestrator stopped and both databases as
they were. Drop the old one, or rename it, and run the block again:

```text
docker compose exec -T postgres dropdb -U agent_platform agent_platform_failed_restore
```

Restore into an empty database. A dump taken before an upgrade does not
hold the tables later migrations added, and `pg_restore --clean` cannot
drop a table those tables still point at, so a restore over the upgraded
database fails and leaves a mix the next start cannot migrate. To go back
to the version before an upgrade, run that version with the dump made
before it.

## Run setup.sh again

`./setup.sh` is safe to run again. It keeps every value `.env`
already has, and it rebuilds the agent image.

It refuses to generate a new secret when `STATE_ROOT/postgres`
already holds a database. That database was created with values only
its owner has. Put those values into `.env`, or point `STATE_ROOT` at
an empty directory.

Each run tries, from a container, what PostgreSQL and the machines
do under `STATE_ROOT`: write, rename, and run a file, set its owner
and permissions, and link to it. It refuses a path where one fails,
before it generates a secret.

`./setup.sh --env-only` writes `.env` and the state directories. It
builds no image.

The stack does not start without `.env`. Each missing value says
`run ./setup.sh first, which writes it into .env`.

## Free disk space

A deleted machine or agent can leave its directory under
`workspaces/`. The sweep lists the directories no live machine or
agent owns, and that nothing changed in for a number of days:

```text
docker compose exec orchestrator pnpm sweep:workspaces --age-days 7
```

It prints each path it would remove. Add `--apply` to remove them.
With `--apply`, each removal first checks the owners again under a
database lock that every new instance or move also takes, so a
directory that gained an owner after the list was made is kept and
printed as kept.

An agent's home is also bounded by its `max_workspace_mib`, and a
machine's directory by the machine's cap
([Agent home](../concepts/agent-home.md)).

## Start over

To go back to an empty box, stop the stack, remove the state
directories, and start the stack again:

```sh
docker compose down
rm -rf .state/{postgres,opensandbox,workspaces,notes,attachments,connectors}
docker compose up --detach --wait
```

`.state` is the default `STATE_ROOT`. Use the path `.env` names when
it differs.

The server applies its migrations to the empty database and creates
the first operator and the `Home` organisation again. `.env` and the
images stay. On a development checkout, `make reset` does the same
([Development](../contributing/development.md#resetting)).

## Logs and metrics

The orchestrator writes one JSON line per event to stdout. Docker
keeps them as `json-file` logs, five files of 10 MB each. Follow them
with:

```text
docker compose logs --follow orchestrator
```

Each line carries `timestamp`, `level`, `run_id`, `guild_id`,
`agent_id`, `operation`, `error_type`, `message`, and `traceback`. It
also carries `machine_id`, `source`, `request_id`, `session_id`,
`path`, `method`, `connection_id`, and `status` when they apply. Warnings and errors
are also written to stderr as one readable line.

Secrets never reach the log. Every value of an environment variable
whose name ends in `API_KEY`, `SECRET`, `TOKEN`, `PASSWORD`, or
`PASSWD` is replaced by `[REDACTED:<name>]` before a line is written.

Every API call from the operator app carries that tab's
`X-Request-Id`. It appears in the log as `request_id`. The app also
reports its own uncaught errors and failed calls to the server, as
`source: frontend`. One id lines up what the operator saw with what
the server did.

At boot the server logs `listening` once it accepts requests, and
`sentry enabled` or `sentry disabled`.

The event loop counts as stalled when it is held 1 second or more.
A stall logs `event loop stalled for <ms> ms` at `warn`, with
`operation: runtime.stall`. A pooled database connection lost while
idle logs `idle database connection lost: <reason>` at `warn`, with
`operation: db.pool`. The pool drops it and opens another on the
next query.

With `SENTRY_DSN` set, Sentry receives, under `SENTRY_ENVIRONMENT`
([Configure](configure.md#error-reporting)):

- errors, as issues
- traces, sampled at `SENTRY_TRACES_SAMPLE_RATE`
- CPU profiles while a sampled trace is open, for a process sampled
  at `SENTRY_PROFILE_SESSION_SAMPLE_RATE`
- every `info`, `warn`, and `error` log line, as a Sentry log whose
  attributes are the line's fields, already redacted
- an `EventLoopBlocked` event with the main thread's stack for each
  stall, at most 10 an hour
- runtime metrics every 10 seconds, under Explore, Metrics:

| Metric | Unit | Measures |
|---|---|---|
| `node.event_loop.delay_max`, `node.event_loop.delay_p99` | ms | Event loop delay |
| `node.cpu` | percent of one core | Server CPU. Two busy cores read 200 |
| `node.memory.heap_used`, `node.memory.rss` | bytes | Server memory |
| `host.load_1m` | | Host load average |
| `host.memory.used` | percent | Host memory |
| `host.disk.free`, `host.disk.used` | bytes, percent | The filesystem under `/` (`mount: root`) and under `WORKSPACE_ROOT` (`mount: workspace`) |
| `db.pool.total`, `db.pool.idle`, `db.pool.waiting` | | The connection pool |
| `db.server.connections`, `db.server.max_connections` | | PostgreSQL client connections |
| `node.event_loop.stall` | count | Each 10 seconds with a stall |
| `db.pool.error` | count | Each idle connection lost |

Sentry never receives user information, cookies, request bodies,
model inputs and outputs, or query data.

`GET /health` answers `{"status":"ok"}` after a database ping. A
monitor outside the box can poll it.

## When it fails

| Message | Cause |
|---|---|
| `run ./setup.sh first, which writes it into .env` | `docker compose` found no `.env`, or one without `STATE_ROOT`, `SECRETS_MASTER_KEY`, `POSTGRES_PASSWORD`, or `OPENSANDBOX_API_KEY` |
| `STATE_ROOT must be an absolute path` | `./setup.sh` found a relative path in `.env`. The sandbox server mounts machine directories by the absolute one |
| `STATE_ROOT is on a filesystem the stack cannot run on` | `./setup.sh` tried, from a container, what PostgreSQL and the machines do under `STATE_ROOT`, and the message names the one that failed. Point `STATE_ROOT` at a directory on a Unix filesystem, such as APFS or ext4 |
| `could not check the filesystem under STATE_ROOT` | `./setup.sh` could not start the container that tries the filesystem. Docker's own message follows: Docker is not running, cannot pull `postgres:17`, or cannot mount the path |
| `this Docker host has cgroup v…, and the stack needs cgroup v2` | `./setup.sh` read the version from `docker info`. Boot the host with the unified cgroup hierarchy, the default of current distributions |
| `… already holds a database, and .env has no …` | `./setup.sh` would generate a secret over a database created with another one. Put that database's values into `.env`, or point `STATE_ROOT` at an empty directory |
| `Network guilds_sandboxes Resource is still in use` | `docker compose down` ran while an instance's container was up. The network stays, and the next start uses it. Nothing to do |
| `Docker network '…' does not exist` | An instance's container could not start: `SANDBOX_NETWORK` names a network this Docker engine does not have, or one whose name has capital letters |
| `instance … is unavailable: its container does not stop` | A container with the instance's identity stays after the sandbox server was asked to remove it. Remove it with `docker rm --force sandbox-<instance id>`, then start the work again |
| `the resource pool of machine … is not in place` | The sandbox server could not give the machine's pool its limits. The message ends with its reason ([Resource pools](../architecture/deployment.md#resource-pools)) |
| A run shows `memory.full` or `harness.out_of_memory`: the instance reached its ceiling | The agent's work took more memory than one instance may have. Give it smaller steps ([Machines](../concepts/machines.md#when-memory-runs-out)) |
| The same errors: the machine reached its limit | The instances at work on the machine together took its memory. Give the machine more under **Settings**, **Machines**, or place agents on another one |
| `container … does not tell its memory use`, logged as `memory.check` | The orchestrator could not read `/sys/fs/cgroup` in an instance's container. A process stopped for memory there goes unnoticed until it can |
| `SECRETS_MASTER_KEY is the all-zero development key: set 32 random bytes` | The server refuses the development key outside the development stack ([Security register](../architecture/security-register.md), SEC-14) |
| `SECRETS_MASTER_KEY must be 32 bytes (base64 or hex)` | The key is not 32 bytes |
| `AUTH_MODE must be compat-cookie, trusted-header` | `.env` names a mode core does not have |
| `HARNESSES_OFF names an unknown harness …` | `HARNESSES_OFF` names something other than `claude-code`, `codex`, `cursor`, or `antigravity` |
| `MAX_CONCURRENT_GENERATIONS must be a non-negative integer` | The value is negative or not a whole number |
| `OPERATOR_EMAIL must be an email address` | The value is set and is not an address |
| `TRUSTED_PROXY_SECRET is required when AUTH_MODE=trusted-header`, and the same for `PUBLIC_BASE_URL` and `OPERATOR_EMAIL` | The proxy mode is missing one of its three settings ([Remote access](remote-access.md)) |
| `OPERATOR_EMAIL is another user's email` | A user other than the box's first already holds that address |
| `host not allowed: reach this server by a loopback address or the host of PUBLIC_BASE_URL` | The request named another host ([Remote access](remote-access.md)) |
| `origin not allowed` | A page from another origin tried to change state or open a WebSocket |
| `untrusted proxy`, `missing trusted email`, or `user not found` | Under `trusted-header`, the request lacked the proxy secret, lacked the email, or named an email no user has ([Remote access](remote-access.md#an-authenticating-proxy)) |
| Create agent, Studio, the Builder, or recipe apply shows `Connect a model provider first` | The organisation has no provider connected. Connect one under **Settings**, **Model keys** ([Model keys](../concepts/model-keys.md#without-a-key)) |
| A run ends with `connect a … key on Model keys` | The organisation has no key for that agent's model provider, or removed it. Connect one under **Settings**, **Model keys** ([Model keys](../concepts/model-keys.md#replace-or-remove-a-key)) |
| Model keys answers `<Provider> rejected the key` or `did not accept the key` | The provider refused `GET /models` with that key. Nothing was saved ([Model keys](../concepts/model-keys.md#the-key-check)) |
| The picker lists a model under `Not offered` | The agent's stored model is not among the organisation's chosen models. It still runs while the provider's key is connected ([Model keys](../concepts/model-keys.md#choose-models)) |
| Model keys cannot browse a provider's catalog, or lists stale models | The box could not fetch models.dev. It serves its last catalog or the snapshot it ships with ([Configure](configure.md#model-catalog)) |
| A run fails at start with `workspace.full` | The agent's home is over its `max_workspace_mib` (or `WORKSPACE_MAX_MIB`), or the machine that stores the home is over its cap. The message names which. Free space from the CLI tab, or raise the cap in the agent's Settings or under **Settings**, **Machines** |
| `machine_id is required: the organisation has more than one machine` | An agent create named no machine while the organisation has several |
| `machine … is full` | The machine already holds as many instances as the policy's `maxAgentsPerMachine` allows |
| Stored credentials fail to decrypt after a restore | The restore runs under a different `SECRETS_MASTER_KEY` than the one the data was written with |

The orchestrator container restarts on its own
(`restart: unless-stopped`). A setting it refuses shows in its log on
every attempt.
