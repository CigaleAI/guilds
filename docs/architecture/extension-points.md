# Extension points

Core is the whole product. One person runs it on their own machine
from one Compose file.

Custom code extends parts of the server and the operator app through
extension points. An extension supplies another implementation of a
core interface. Core ships a default for every point and runs with
no extension loaded.

The hosted service is one repository that does this. It supplies the
extensions it needs, including sign-in, billing, and sandboxes on
more than one host. Any repository can supply extensions the same
way. That service is proprietary and documented in its own
repository.

## Rules

1. **An extension depends on core, never the reverse.** No core
   module imports an extension's, reads its settings, queries its
   tables, or branches on the extension that is running.
2. **Core is the whole product.** Guilds, agents, runs, tools,
   connectors, subscription agents, Studio, Builder, recipes, collections,
   and usage are core. An extension adds no agent feature.
3. **Core starts on Docker alone.** No cloud account, email
   provider, payment provider, or object store. Every instance key
   is optional: the operator sets the ones they want, each switches
   its feature on, and a feature without its key is off and says
   so. A run needs the organisation's own model key: core reads no
   instance key for a model provider.
4. **Core does not authenticate.** Whoever reaches the port is the
   operator. The stack listens on loopback. A box reached from
   elsewhere sits behind the operator's own proxy, and that proxy
   decides who gets through ([Remote
   access](../operations/remote-access.md)).
5. **Core runs every guild on one host.** The control plane and
   every organisation's machines run on the Docker host of the
   Compose stack. Core never assumes every machine shares one host:
   where a machine runs and where its directory lives come from the
   sandbox provider.
6. **Custom code attaches at an extension point.** When an extension
   needs something core lacks, core gains an extension point with a
   default of its own. Core gains no branch for that extension.
7. **The core repository is the source of truth.** Core changes
   land here. A repository that extends core adds its code over a
   pinned core revision and carries no patch to core.

## What an extension may replace

Each extension point is a core interface with a core default. An
extension supplies another implementation when it composes the
server or the operator app.

The server's composition root is `createServer` (`src/compose.ts`).
It takes a list of `ServerExtension` (`src/extension.ts`). The
extending repository has an entry point that loads its configuration
and hands its extensions to `runServer` (`src/run.ts`). Core's
`src/server.ts` passes none.

A factory on `ServerExtension` (`policy`, `modelCredentials`,
`instanceAdmin`, `sandboxes`, `identity`) runs once at boot and
receives the database connection as `db`, a `Queryable`
(`db/pg.js`); `sandboxes` also receives the configuration and the
master key, `identity` the configuration. `blobStore` receives the
configuration alone. Where several extensions supply a factory, the
first one that returns a value is used; every extension's
`orgCreated` hook runs. The extension reads and writes core's
tables through the `db/` modules the package exports (`db/orgs.js`,
`db/users.js`, `db/connectors.js`, `db/mcp.js`, `db/usage.js`,
`db/machines.js`), builds the column lists of its own tables with
`db/columns.js` and throws `db/errors.js`'s `RowMissing` where a write
finds no row, and loads a connector with its overrides applied
through `connectors/servers.js`.
Each function takes that connection, or the client of a transaction
the extension has open, as its first argument; a function whose
writes commit together runs them in a savepoint of that transaction.

`loadConfig` (`src/config/index.ts`) takes the `AUTH_MODE` values
an extension identifies requests in, beside core's `compat-cookie`
and `trusted-header`. Paths below are under
`apps/orchestrator/src/` unless they say `apps/web`.

| Extension point | Interface | Supplied by | Core's default |
|---|---|---|---|
| Identity | `IdentityProvider` (`http/identity.ts`) | `ServerExtension.identity` | `compat-cookie` or `trusted-header` |
| Organisation policy | `OrgPolicy` (`policy/index.ts`) | `ServerExtension.policy` | `OPEN_POLICY`: no cap |
| Model credentials | `ModelCredentialsProvider` (`llm/credentials.ts`, exported as `llm/credentials.js`) | `ServerExtension.modelCredentials` | The organisation's own row under Settings → Model keys |
| Organisation created | `OrgCreatedHook` (`db/orgs.ts`) | `ServerExtension.orgCreated` | Nothing |
| Sandbox provider | `SandboxProvider` (`extension.ts`) | `ServerExtension.sandboxes` | One `RunSandboxes` (`sandbox/`) |
| Blob store | `BlobStore` (`lib/blob-store.ts`) | `ServerExtension.blobStore` | `FileBlobStore` under `ATTACHMENTS_ROOT` |
| Instance admin | `InstanceAdmin` (`http/instance-admin.ts`) | `ServerExtension.instanceAdmin` | An owner of the seed organisation `org_home` |
| Instance integrations | `Integration[]` (`instance/integrations.ts`) | `ServerExtension.integrations` | Core's registry ([Instance keys](#instance-keys)) |
| Connectors | `ConnectorEntry[]` (`connectors/registry.ts`) | `ServerExtension.connectors` | Core's folders under `src/connectors/` |
| Database | `migrate(pool)`, `seed(pool)` | `ServerExtension.migrate`, `.seed` | Core's chain and seeds ([Data](#data)) |
| Routes | `routes(app, deps)` | `ServerExtension.routes` | Core's routes |
| Operator app slots | `AppSlots` (`apps/web/src/app/slots.ts`) | `mount(slots)` (`apps/web/src/mount.tsx`) | None filled ([Web app](web-app.md#extension-slots)) |
| Operator app build | the build directory | `ServerExtension.webApp` | `apps/web/dist` |

### What each point takes

- **Identity.** `currentUser(request)` returns the request's user or
  a 401. An optional `onSend` renews a credential as each response
  is sent. An optional `describe()` adds what its sign-in page needs
  to `GET /api/auth/config`. Core's modes read the `X-Guilds-User`
  header or `guilds_user` cookie (`compat-cookie`), or the proxy's
  email header (`trusted-header`). A mode core does not implement,
  with no provider for it, signs no one in. `GET /api/auth/config`
  and `GET /api/auth/me` are core's (`http/me-routes.ts`).
- **Organisation policy.** `standing(orgId)` returns the
  organisation's `OrgLimits` and whether it is blocked. The limits
  are the agent (`maxAgents`), browser-agent (`maxBrowserAgents`),
  subscription-agent (`maxSubscriptionAgents`, every agent that holds
  a harness, as `countsAsSubscriptionAgent` reads it), each counted
  by the agents' instances, guild, machine
  (`maxMachines`), instances-per-machine (`maxAgentsPerMachine`), and
  concurrent-run caps; the monthly Studio and
  Builder quota and their generation budgets; the organisation's own
  MCP servers; monthly calls on a connector's platform login by
  slug; and the highest tool result limit the organisation sets
  (`maxToolResultBytes`, 256 KB when left out and never above it).
  `OPEN_POLICY` caps nothing, and every organisation runs
  under the instance's own ceiling (`MAX_CONCURRENT_GENERATIONS`).
  Core checks every cap against the policy it is given. A refusal
  names the limits' `source` (`<source> limit reached: agents`).
  A blocked standing refuses run preparation and admission, browser and
  terminal access, machine creation and resizing, guild creation, agent
  placement and coach claims. Active agent generations and proxied
  WebSockets recheck standing every 30 seconds. A refusal or a failed
  check requests cancellation of the generation or closes the socket.
- **Execution targets.** An organisation policy can supply `targets`
  (`policy/targets.ts`). An execution target groups the machines
  eligible for a guild. Core treats its ID as opaque. An installation
  without a provider uses organisation-wide placement and rejects
  explicit targets with 422.

  `resolve(db, scope, mode)` returns the target's ID, organisation ID
  and eligible machine IDs, or null to refuse placement. Resolve an
  existing guild from its stored placement. For a new resource, accept
  an eligible `execution_target` or select the sole eligible target.
  Refuse an ambiguous choice. Core verifies the organisation, explicit
  target and named machines, then applies its visibility, resource
  and capacity checks. A mismatch returns 409.

  Preview reads are advisory. In write mode, lock the placement records
  on the supplied transaction until commit. Machine and guild creation
  call `bind(db, target, resource)` there after inserting the resource.
  A failure rolls back both rows. Keep placement records tied to their
  resource on deletion, including when a recipe undoes its work.
  Agent creation, config edits, moves and machine resizing recheck the
  target on the connection writing the change.
- **Model credentials.** The optional `systemOneKey(orgId)` scopes group
  routing, history selection and optimized browsing. An empty string disables
  System One. Undefined uses the instance configuration. An optional third
  argument to `modelCredentials(orgId, provider, media)` distinguishes image
  and video checks, starts and video polling. Only a start initiates paid
  generation. Video calls carry the stable job ID. The method returns
  the `apiKey`, an optional `baseURL`, and an optional `onUsage`
  callback core calls once per completion with the run id, model,
  token usage, and cost. It returns null while the provider is not
  connected. It may throw a `PolicyError`, which core shows and does
  not start the run on. A provider whose credentials resolve while
  the organisation's row holds no key is shown as provided by the
  platform (`source: "platform"`). Core's default decrypts the
  organisation's row and has no callback. Who pays, whether a
  budget exists, and what the callback does are the implementation's
  ([Orchestrator](orchestrator.md#credentials)).
- **Organisation created.** The hook runs inside the transaction that
  creates an organisation. Hooks from several extensions run in
  order. `insertOrg` and `insertUser` (`db/orgs.ts`, `db/users.ts`)
  run the hook they are passed. The routes pass `AppDeps.orgCreated`,
  which is the extensions' hooks unless the caller of `buildApp`
  gives its own. Hooks run after owner membership and before the
  initial machine. When any hook returns `defer-machine`, the organisation
  starts empty. All hooks still run and share the transaction.
- **Sandbox provider.** `GenerationSandboxes`
  (`generation/machines.ts`), keyed by instance. A container is
  described by a `RuntimeSpec` and found by a `RuntimeKey`, an instance
  and the machine whose pool it is in (`sandbox/runtime.ts`,
  exported as `./sandbox/runtime.js`):

  | Call | Contract |
  | --- | --- |
  | `ensure(spec, creation)` | The instance's running container, with the creation and the machine it is labelled with: the one that holds the instance's identity when it fits `spec`, else a new one labelled `creation`, made once the other is gone. No container had `creation` before the call, and a call makes one container of it at most: a create that may have made one is not repeated under it, the call throws. It throws rather than start a second container of the instance |
  | `fits(spec)` | Whether the instance's running container is the one `spec` would create ([The container](../concepts/machines.md#the-container)); false when it has none |
  | `connectRunning(key)` | The running container, with the creation and the machine it is labelled with, or null when there is none; null too when its host is gone for good, and when another container took its place before it was connected to. It throws when the host cannot be reached now. Its commands run in the container itself, where core reads the container's memory from `/sys/fs/cgroup` ([Instances' containers](orchestrator.md#instances-containers)) |
  | `destroy(key)` | Returns once the instance has no container, which is at once when its host is gone for good. It throws when a container stays, or when the host cannot be reached now |
  | `listContainers()` | `containers`, this install's and those that name no install, in any state; and `unreadMachines`, the machines on a host it could not read now. A machine whose host is gone for good is not among them. One of the containers may be missing |
  | `listInstanceContainers(key)` | The instance's containers, in any state, as its host has them at the call; none when the host is gone for good. It throws when the host cannot be reached now, and when one of them is another install's or worker's |
  | `removeContainer(container)` | Removes one listed container, on the host its `hostId` names, and returns `removed` once it is gone; throws when it stays. A container that has its `sandboxId` since, and differs in its install, worker generation, instance, machine or creation, is another one: it stays, and the call returns `replaced` |

  A start records a new `creation` in the instance's row, then calls
  `ensure` with it. When the row says a container runs and `fits` holds,
  the start calls `connectRunning` first, and uses the container without
  `ensure` when it has the creation of the row. What a provider checks or
  sets up in `ensure` is then not done for that start.

  Starts of several instances of one machine come together, each with the
  machine's size as it read it, so one may bring a size older than
  another's. A `RunSandboxes` creates one container at a time in a pool,
  and gives the pool no less than the size a container in it was created
  under. A provider that keeps one `RunSandboxes` for a host has both; one
  that creates containers itself does the same.

  A provider that places machines by the room left on a host may count
  each at its size. Core writes a smaller size once every container in the
  machine's pool is confirmed gone, with every start in it waiting until
  the transaction ends ([Resizing](../concepts/machines.md#resizing)). A
  reservation lowered in that transaction, by a trigger on `machines` for
  one, is lowered when nothing runs in the pool, and the next container
  gives the pool the new size. Core first tries the same write, before it
  stops anything, in a transaction it rolls back: `targets.resolve` is
  called in `"write"` mode and the triggers fire in both. A refusal by
  core, `targets` or the extension's own trigger comes from the first, and
  no instance stops. In the second it comes only of what changed
  meanwhile: that one rolls back too, and the machine keeps its size with
  its idle instances stopped. What `resolve` and the triggers do stays in
  the database, on the connection they are given, so that a rollback
  undoes it. A larger size
  is written while containers run. Core confirms the containers gone with
  `destroy`, `listContainers` and `removeContainer`, and refuses the
  smaller size when one of them throws or the machine is in
  `unreadMachines`. An extension changes a machine's size through core's
  route alone: a write of its own to `machines` stops nothing.

  Core calls `listContainers` once at startup and once in each pass, every
  minute, to find the instances to settle, and before and after it empties
  a machine's pool. A listing of many containers is
  read in parts while containers come and go, so it may miss one: core
  takes a container for gone only on `listInstanceContainers`, which it
  calls for each instance with a row that it settles. The machine in its
  key is the one the row names, which a container left in another
  machine's pool is not on. A provider with
  several hosts bounds how long it waits for each, reads them together,
  and names the machines of one that does not answer in `unreadMachines`;
  it throws only when it cannot tell which machines it read. Startup fails
  when the call throws, and goes on past an unread machine.

  Core leaves alone the row of an instance on an unread machine, whatever
  its state, and asks nothing of that machine's host until the next pass,
  but for what an operator or a run needs there. For an instance of a machine that was read, whose listed containers
  and row differ, core calls `listInstanceContainers`. It keeps the running
  container the row records, removes any other with `removeContainer`, and
  drops the row when none is left. When either call throws, the row stays
  for the next pass.

  Each listed container has a `hostId`, the host the provider read it on,
  an `installId`, null for one that names no install, and a
  `workerGeneration`, null for one that names none. Core removes
  one that names no install only when its `machineId` is a machine of its
  own database, so a provider lists it and does not judge it. Another
  install's container is never listed, connected to or removed.

  On a container and an agent's seat (agent id, instance id, machine id,
  browser language): `startBrowser`, `novncTarget`, `cdpTarget` (the
  upstream base and headers of the agent's DevTools relay), `startCli`,
  and `cliTarget`. An optional `harnessesOf(machineId)` gives the
  harness CLIs the machine's containers carry. An optional
  `machineHost(machineId)` gives the host id, workspace root, and
  proxy URL a machine runs with. `SandboxProvider` adds `start` and
  `close`. Core's `RunSandboxes` runs on `OPENSANDBOX_URL` and
  `WORKSPACE_ROOT`, every machine on this host. It creates each
  container in its machine's
  [resource pool](deployment.md#resource-pools), and removes one only
  while it carries the labels it was listed with, so every host's server
  is the one this version builds: an earlier one removes whichever
  container has the id. One a provider builds derives its
  containers' command daemon tokens from the `apiKey` it is given
  ([The command daemon](orchestrator.md#the-command-daemon)).

  The provider is built from `SandboxServices` (`src/extension.ts`): the
  database, the configuration, the master key, and `installId`, the
  [install's identity](../concepts/machines.md#the-install). Each
  `RunSandboxes` is given that `installId`, and a `hostId` when the
  provider has several hosts; without one the host is `local`. It labels
  its containers with both, and with its `generation` when it has one, and
  treats a container that carries another value of any of them as another
  install's or worker's.

  The headers a target returns are sent with every request to it. A
  provider can supply
  `workspace(machineId)` for asynchronous preparation, file access,
  profile storage, snapshots and removal. Its calls name a home
  by its instance's id, an `InstanceId`, and the machine is the one the
  home is stored under, which is not always the one the agent is on.
  Return an opaque `AgentFiles` for remote homes. Scripts and disk
  measurements run through the sandbox. An agent changes machine only
  between two whose workspaces have the same `identity`: host,
  generation and volume. Only mounted roots participate in legacy layout
  migration.
  Providers with placement must supply `cleanup.capture` inside the
  deletion transaction and an idempotent `cleanup.destroy` for the
  recorded target. The `machine_cleanup` queue survives deletion and
  retries on startup and during service. A sandbox handle's optional
  `control` supplies its harness MCP origin and a live allocation check.
  MCP grants recheck it on requests and queued calls. Browser and CLI
  WebSockets recheck it alongside organisation standing every 30 seconds.
- **Blob store.** `ATTACHMENTS_ROOT` is `STATE_ROOT/attachments` on
  the Compose stack. Without it, core uses `MemoryBlobStore`, which
  the tests use.
- **Instance integrations.** Each declares its `source` (`store` or
  `env`) and its `fields`. An extension's are listed with core's in
  `GET /api/instance`, and its store integrations are written through
  the same admin routes.
- **Connectors.** Each is built from a connector folder with
  `folderEntry(manifest, adapter, folder, publisher)`. An
  extension's are installed after core's, before the seed runs, and are
  listed and seeded like core's. A slug core already has fails boot.
- **Database.** An extension's migrations and seeds run after core's,
  on every boot.
- **Routes.** An extension's routes are registered on the Fastify app
  before core's.
- **Operator app slots.** Core's entry passes none: the app is whole
  without a slot. The app reads `GET /api/instance` for the
  integrations.

## How an extending repository holds core

A repository that extends core holds this repository as a git
submodule pinned to a commit. Beside it sit its own server package,
its own operator app, its Compose overlays, and its deployment
files. It passes its extensions when it composes the server and the
operator app.

- **Workspace.** Its pnpm workspace spans core's packages
  (`core/apps/*`, `core/packages/*`) and its own, under a lockfile
  of its own. Its packages list core's as dependencies and import
  only what those packages export.
  `apps/orchestrator/package.json` lists under `exports` the
  modules another package may import: the composition root and
  process runner, the extension interfaces, and the domain modules
  and test helpers an extension builds on. A module left off the
  list does not resolve from outside. `apps/web/package.json`
  exports `mount`, the slots (`app/slots`), the router
  (`app/router`), the build recipe (`vite`, `appConfig()` in
  `vite.app.ts`), and what an extension's screens use: the API
  client and session (`api/client`, `api/session`), the API types,
  one module per domain (`api/types/<domain>`), the guards that
  narrow what the server sends (`api/wire`), identity
  (`app/identity`), formatting (`app/format`), the tool-call
  formatting of a run (`features/agent/runs/toolFormat`), and the
  member role helpers (`features/settings/members`).
- **Agent and instance ids.**
  `@guildsrun/orchestrator/lib/instance-ids.js` exports `AgentId` and
  `InstanceId`, branded string types that are not assignable to each
  other. `asAgentId` and `asInstanceId` validate a string and throw
  `NotAnAgentId` or `NotAnInstanceId`; `isAgentId`, `isInstanceId`
  and `isExtraInstanceId` test one. `primaryInstanceId` gives an
  agent's primary instance id, which equals the agent id. An extra
  instance's id is `inst_<ULID>`, never an agent id. Every valid id
  is path-safe: one path segment of letters, digits, `_` and `-`.
- **Boundary lint.** `lint/boundary.js` is an Oxlint plugin a core
  package loads from its `.oxlintrc.json` with the packages it may
  not import and the repository its relative imports must stay inside.
  It fails any orchestrator, web or design-system file, tests and
  scripts included, that imports one of those packages or a relative
  path that leaves core's repository. No file is excepted. Core's
  repository holds nothing of an extension and passes its own check
  alone. The same plugin refuses a module that hands on another
  module's exports, except the indexes the package names ([Code
  guidelines](../contributing/code-guidelines.md#boundaries)).
- **Images.** Core's image (`apps/orchestrator/Dockerfile`) holds
  no extension code, starts core's entry point, and serves core's
  build of the operator app. Its `CORE` build argument is where
  core sits in the build context and under `/app`. The extending
  repository builds that Dockerfile from its own root with
  `CORE=<its core directory>`, so the install comes from its
  lockfile. Its own Dockerfile adds its server package and its
  app's build to the result, started from its entry point.
- **Compose.** Its Compose files are overlays on core's
  `docker-compose.yml`. Relative paths in the merged files resolve
  from core's directory. `SANDBOX_NETWORK` names the Docker network
  sandboxes run on: a deployment whose firewall rules name `docker0`
  sets it to `bridge`
  ([Deployment](deployment.md#the-sandboxes-network)).
- **Makefile.** Core's `Makefile` runs in whichever root includes
  it. `CORE` is core's path under that root (`.` in core's
  repository). `COMPOSE` is the Compose command that reads that
  root's `.env`. The extending repository's Makefile sets `CORE`,
  its development stack (`DEV_STACK`, `COMPOSE_DEV`, `DEV_BASE_IMAGE`,
  `WEB_PACKAGE`, `SEED_USER`, `SEED_ORG_SLUG`,
  `EXTENSION_TEST_PACKAGES`, `EXTENSION_COMPOSE_FILES`), and
  `SECRET_GOALS`, the goals that start a box with real secrets and
  therefore get no development default. It then includes core's
  and adds its own targets. In that repository `make up` and
  `make dev` start its stack. `make -C <core directory> up` starts
  core alone.
- **Check.** `scripts/check.sh` checks that repository when
  `CHECK_ROOT` names its root. The checkout, the install, and
  every step happen there, with core and any other submodule at
  the commit it pins. Its `check.steps` adds steps, one per line: the
  lane it joins (`orchestrator` or `web`), a name, and the command
  ([Development](../contributing/development.md)).

## Instance keys

An instance key is a credential the box holds for everyone on it,
as opposed to an organisation's model key, secret, or connection.
No instance key serves a model provider: the organisation's own key
does ([Orchestrator](orchestrator.md#credentials)).
Each belongs to an integration. An integration declares its fields
(`name`, `label`, `secret`, `optional`, `multiline`, `placeholder`,
and for an env field a `default` used while the variable is unset)
and its `source`, `store` or `env`. It is `on` when every required
field has a value, `incomplete` when some do, and `off` when none
does; an optional field tunes it and never switches it off.

- Core requires none and starts with none.
- A `store` integration's values are entered by a platform admin on
  Admin's Platform keys tab, through
  `PUT /api/admin/instance/keys/:integration`, and removed with
  `DELETE` on the same path (`http/admin-instance-routes.ts` over
  `connectors/instance-keys.ts`; anyone but an instance admin gets
  404). The store (`instance/keys.ts`)
  keeps one row per integration in `instance_keys`, encrypted with
  AES-GCM under `SECRETS_MASTER_KEY`, with who wrote it and when.
  It is decrypted into a process snapshot at boot and again after
  every write, and a reader resolves a field from that snapshot at
  call time, so a change takes effect without a restart. A write's
  effects (`connectors/instance.ts`) sync the platform logins, and a
  GitHub App replaced by one with another App ID, or removed,
  disconnects every GitHub login installed with it, after the admin
  confirms with the count. No route returns a value.
- An `env` integration's values are read from the orchestrator's
  environment at start. The operator writes them in `.env`
  ([Configure](../operations/configure.md)). The Compose files
  name no instance key; `.env` reaches the container through
  `env_file`, so a variable set in the shell alone does not.
  Platform keys shows them read-only.
- One registry (`src/instance/integrations.ts`) names every
  integration, its source, its fields, and what it switches on.
  Modules ask the registry (`integrationValue`, `integrationValues`,
  `missingFields`, `integrationState`), not the environment or the
  table. An extension registers its own integrations through its
  extension, in the same shape: each declares its `source` and its
  `fields`, and a `store` one is written through the same routes.
  An integration's optional `validate(values)` refuses values its
  fields alone allow by throwing an `IntegrationValueError`; the write
  is then a 422 with its message. System One's refuses a `provider`
  other than `typesafe`.
- A connector may declare an integration of its own,
  `connector:<slug>`: a platform key (`auth.instance: { "own": true }`
  on a token connector; its fields are the login fields) or an OAuth
  client (`configured` with no provider; `client_id` and
  `client_secret`). `connectors/instance.ts` derives these from the
  platform connector rows at boot and after a connector is
  installed, updated, removed, reloaded, created, or patched, and
  `installedIntegrations()` lists core's, an extension's, then these.
  They are store integrations like the others, written through the
  same routes; a registry connector's row is deleted with it. The
  `{ integration, field }` form of `auth.instance`, the box's OAuth
  client (`oauth.provider`), and the GitHub App are for connectors
  the box ships, core or an extension: a connector installed at
  runtime may not name them
  ([Registry](../tools-and-connectors/connector-registry.md)).
- The instance descriptor (`GET /api/instance`, any signed-in
  user) reports each integration's `source`, its state, which
  fields are set (for an env field, whether the variable itself is
  set; a default does not count), never a value, its setup flow
  when it has one, and what it switches on: native tools and
  connector slugs. An instance admin also sees when and by whom a
  store integration was written. The operator app turns off what
  depends on a missing integration, names it, and offers a platform
  admin the way to Platform keys. Admin's Platform keys tab lists
  every integration with its state and takes a store integration's
  values.
- An instance key is the instance's own. A connector's platform
  login on one counts each organisation's calls a month, and
  `OrgLimits.monthlyConnectorCalls` caps them; core's open policy
  caps none.

| Integration | Source | Fields | Switches on | Without it |
|---|---|---|---|---|
| Web search | store | `api_key` | The Tavily connector's platform login, `tavily_search` | The platform login is disconnected and runs leave `tavily_search` out; an organisation may connect a Tavily key of its own |
| System One | store | `api_key`, and `provider` (`typesafe` while blank, and the only one accepted) and `model` to tune it | Recipient and history selection in group chat, and the agent-optimized browser | Tag rules and the last 10 messages, and no agent-optimized browser |
| GitHub App | store | `app_id`, `slug`, `private_key`, `client_id`, `client_secret`, entered by hand or filled by the manifest flow ([GitHub](../tools-and-connectors/github.md#step-1-create-the-app)) | The GitHub connector and a guild's repositories | Tools marks the connector **Not set up**, names the missing fields, and disables Connect; a Connect sent anyway answers 422 |
| Google connectors | store | `client_id`, `client_secret` | The Gmail and Drive connectors ([Gmail and Drive](../tools-and-connectors/google.md)) | As for the GitHub App |
| Error reporting | env | `SENTRY_DSN` | Sentry | Structured logs only |
| Registry | env | `REGISTRY_URL`, the guilds.run registry while unset; `REGISTRY_PUBLIC_KEY` | Installing connectors and recipes from a registry; with the key, only from a signed index | Set empty, the box is offline |
| Connector code | env | `CONNECTORS_CODE_TIER=1`, `CONNECTORS_ROOT` | Registry connectors with adapter code, loaded at boot | A code install is refused and code on disk is not loaded |

`SECRETS_MASTER_KEY`, the PostgreSQL password, and the OpenSandbox
key are not integrations. The box cannot run without them.
`./setup.sh` generates them. `.env.example` lists the error
reporting variables and no store integration's fields. The Compose
file sets `CONNECTORS_ROOT` under `STATE_ROOT`. Code
and the other pages call instance keys platform keys.

## Data

Core's tables are in schema `public`. Its migration chain starts at
`0001_baseline` in `apps/orchestrator/drizzle/`, a snapshot of its
tables, recorded in `public.__drizzle_migrations`
([Orchestrator](orchestrator.md#postgresql)).

An extension keeps its tables in a schema of its own. The two never
share a name. A core box has no such schema. Its migration chain
starts at a baseline of its own, recorded in that schema, and is
applied by its extension's `migrate` after core's.

An extension's table may reference a core table. No core table
references an extension's. An extension's SQL that reads core's
tables, and a seed that writes rows in them, follows a change to
those tables' columns.

A database applies a migration only when its stamp is later than
the last one it recorded. Every migration is stamped after the one
before it and before the build that ships it.

## Names

The product is guilds.run. Cigale AI is the company that makes and
operates it.

Identifiers carry the product's name:

- the `@guildsrun/*` packages
- the Compose project `guilds`
- the `guilds-*` runtime helpers and `GUILDS_*` sandbox variables
- the `guilds_*` cookies and `X-Guilds-*` headers
- the `guilds.recipe` format

"Cigale" names the company or its data product and nothing else.
The Cigale connector in the catalog is the one place it appears in
core.

## Licence

Core is free software under the GNU Affero General Public License,
version 3 only, copyright Cigale AI (`LICENSE`). Every core
package declares `AGPL-3.0-only`.

Custom code plugs into core by importing it. Under the licence
anyone who offers that extended software publishes it. The copyright
holder does not have to. That holds only while Cigale AI owns or
can relicense everything in core, and no contributor agreement is
in place.

`THIRD_PARTY_NOTICES.md` lists what a build ships that others
wrote.
