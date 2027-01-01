# Organisations

An organisation is the root of ownership on the box. It owns
[guilds](guilds.md), the [machines](machines.md) its agents run on,
[secrets](secrets.md), connector logins, [model keys](model-keys.md),
organisation [notes](notes.md) and [collections](collections.md), and
its [usage](usage.md). Nothing is shared between organisations.

People join an organisation as members. A [user](users.md) can be a
member of several organisations and works in one at a time. Inside a
guild, a member who works with its agents is an
[operator](operators.md).

## Why it exists

An organisation keeps one team's work, credentials, and bills apart
from another's on the same box. Its owners and admins decide which
models it pays for, which machines it runs, which secrets its agents
receive, and who else joins.

## How it works

[How it fits together](how-it-fits.md#the-hierarchy) draws what an
organisation holds. Guild names are unique within an organisation.
Agent names are unique on the whole box. Every agent sits on one
machine of its own organisation.

### Members and roles

Each member has one role:

| Role | Can |
|---|---|
| `owner` | Everything an admin can, plus add, promote, demote, and remove owners |
| `admin` | Change the organisation's name, slug, largest file, and tool result limits, add and remove members and admins, change their roles, manage machines, model keys, and every secret |
| `member` | Read the organisation's settings, use every guild they can see, and manage secrets granted inside guilds they can see |

Every member lists every secret of the organisation as metadata,
never a value ([Secrets](secrets.md)).

The last owner cannot be demoted, cannot leave, and cannot be deleted
while the organisation has other members or guilds. Owner changes in
one organisation run one at a time, so two at once cannot leave it
without an owner. A member who is
the only admin of a guild cannot be removed until that guild has
another admin.

### The personal organisation

A new user gets a personal organisation with themselves as owner. It
takes the user's name. While it is the user's only membership, the
app shows no organisation switcher.

Every new organisation, whichever path creates it, starts with one
`standard` machine named `default`.

### The current organisation

A user works in one organisation at a time. Every list the app shows
belongs to it:

- its visible guilds: the guilds open to the organisation, plus the
  private guilds the user operates
- its secrets
- its connector logins

Anything in another organisation answers as if it did not exist.

### Limits

The organisation policy can cap agents, guilds, machines, agents per
machine, concurrent generations, and more ([Policy](#policy)). It can
also block an organisation, which then creates no agent and runs no
generation. Core's policy caps nothing and blocks no one. The
box-wide ceiling on concurrent generations is
`MAX_CONCURRENT_GENERATIONS` ([Configure](../operations/configure.md)).
An extension may supply a policy of its own
([Extension points](../architecture/extension-points.md)).

### Deleting an organisation

There is no delete control and no delete route. An organisation is
deleted when [deleting a user](users.md#deleting-a-user) leaves it
with no member and no guild. Its usage then appears in no listing.
The box-wide total keeps it.

## In the app

### Switching organisation

The account menu switches organisation when the user has several
memberships. The page reloads at that organisation's home. The
**General** tab of **Settings** offers the same choice as **Working
in**.

The app has no control to create an organisation or to leave one.
Both are API routes. In the app, a new organisation comes only with a
new user, from **Admin**, **Users**.

### The Settings page

**Settings** (`/settings`) holds the organisation's settings. It
opens from the account menu. Its header names the organisation. Its
tabs (`?tab=`), in this order, with any an extension adds placed among
them:

- **General**: the user's own profile ([Users](users.md)), then the
  organisation's name and slug, its **Largest file (MiB)**, the
  largest [file](files.md) an agent shares or an operator uploads,
  and its **Tool result limit (KB)**, from 64 to 256, the most one
  tool result of a run holds
  ([The tool result limit](../tools-and-connectors/tools-in-a-run.md#the-tool-result-limit))
- **Members**: every member with their role
- **Machines**: [Machines](machines.md)
- **Model keys**: [Model keys](model-keys.md)
- **Secrets**, **Tools**: the organisation-scope access view
  ([Access](access.md))
- **Usage**: [Usage](usage.md)

### General, Organisation

The **Organisation** group shows **Working in** when the user has
several organisations, then **Name** and **Slug**. Owners and admins
edit and **Save** them. Other members read them, with a line that
owners and admins change them.

### Members

**Members** lists every member with their role. Owners and admins
add a member by the `@name` of their account on the box, with a role,
and change roles from a picker. Owners give any role; admins give
**Admin** or **Member**. An admin never touches an owner. No one
changes or removes themselves here. Removing a member asks first: the
member loses access to every guild in the organisation, and their
messages and notes stay.

## Rules and limits

| Rule | Value or behaviour |
|---|---|
| Organisation name | Required, at most 80 characters, no control characters |
| Slug | Lowercase letter first, then lowercase letters, digits, and hyphens; 63 characters at most; unique on the box |
| Largest file | A whole number of MiB from 1 to 256; 30 until set ([Files](files.md)) |
| Tool result limit | From 64 KB to 256 KB, or the lower ceiling the policy gives; 64 KB until set ([Tools in a run](../tools-and-connectors/tools-in-a-run.md#the-tool-result-limit)) |
| Who creates an organisation | Anyone on `compat-cookie`; the instance admin otherwise; API only |
| First machine | One `standard` machine named `default` |
| Guild names | Unique in the organisation |
| Agent names | Unique on the box |
| Last owner | Cannot be demoted or leave |
| Only admin of a guild | Cannot be removed from the organisation |
| Owners | Only an owner adds, promotes, demotes, or removes one |
| Another organisation's data | Answers 404 |
| Limits in core | None |

## Reference

### Fields

The `orgs` table:

| Column | Meaning |
|---|---|
| `id` | The organisation id |
| `name` | At most 80 characters |
| `slug` | Unique (`orgs_slug_key`). The server checks `^[a-z][a-z0-9-]{0,62}$` |
| `default_model` | The default model, `{provider}/{model}`, or null ([Model keys](model-keys.md)) |
| `max_file_mib` | The largest shared file, in MiB: 1 to 256 (`orgs_max_file_mib_range`), 30 by default |
| `tool_result_max_bytes` | The [tool result limit](../tools-and-connectors/tools-in-a-run.md#the-tool-result-limit), in bytes: 65536 to 262144 (`orgs_tool_result_max_bytes_range`), 65536 by default |
| `created_at`, `updated_at` | Timestamps |

`org_members` holds `org_id`, `user_id`, `role` (`owner`, `admin`, or
`member`), and `created_at`. Deleting a user or an organisation
deletes its rows. A guild's operator rows hang off the membership,
so leaving the organisation removes the user from its guilds.

Code: `apps/orchestrator/src/organisations/` (`index.ts` for the
rules, `service.ts` for the changes).

### Selection

The selected organisation is the `X-Guilds-Org` header or the
`guilds_org` cookie.

- One membership and no header selects that organisation.
- Several memberships and no header is 400.
- An organisation the user is not a member of is 404.

Cross-organisation reads and writes return 404.

### HTTP

`:id` is the organisation id. A caller who is not a member gets 404.
A route the caller's role does not allow is also 404. Every field
below is a string, except `max_file_mib` and
`tool_result_max_bytes`, numbers; a field of another type is 422
naming it.

- `GET /api/orgs`: the user's organisations, each with its
  `max_file_mib`, its `tool_result_max_bytes`, and their `role`.
- `POST /api/orgs`: `name` and `slug`. Anyone on `compat-cookie`, the
  instance admin otherwise, and 404 to anyone else whatever they send.
  The caller becomes its owner. 201. 422
  for an invalid name or slug. 409 when the slug exists.
- `GET /api/orgs/:id`: the organisation with the caller's `role`.
- `PATCH /api/orgs/:id`: any of `name`, `slug`, `max_file_mib`, and
  `tool_result_max_bytes`, for owners and admins. 422 for an invalid
  value, a `max_file_mib` that is not a whole number from 1 to 256
  included, or a `tool_result_max_bytes` that is not a whole number
  from 65536 to 262144 included. 409 when the slug exists, and 409
  `<source> limit reached: tool result bytes` for a
  `tool_result_max_bytes` above the policy's `maxToolResultBytes`. A
  new slug moves the organisation's host notes folder `orgs/<slug>`
  when the new one does not exist yet. A change of
  `tool_result_max_bytes` is recorded in `config_changes`.
- `GET /api/orgs/:id/members`: every member with `user_id`, `name`,
  `image`, `color`, `role`, and `created_at`.
- `POST /api/orgs/:id/members`: `user_id`, or the user's `name`, and
  an optional `role` (default `member`). The name is trimmed, may
  start with `@`, and is matched in lower case. Adding an owner takes
  an owner; adding anyone else takes an owner or admin. 201. 422 with
  neither `user_id` nor `name`, or for an unknown role. 404 for an
  unknown user. 409 when the user is already a member.
- `PATCH /api/orgs/:id/members/:user_id`: `role`. Promoting to owner
  or changing an owner takes an owner. Other changes take an owner or
  admin. 409 `last owner cannot be demoted`. 404 for an unknown
  member.
- `DELETE /api/orgs/:id/members/:user_id`: 204. Any member may remove
  themselves. Removing an owner takes an owner; removing anyone else
  takes an owner or admin. 409 `last owner cannot leave`. 409 when the
  user is the only admin of a guild in the organisation. 404 for an
  unknown member.
- usage: `GET /api/usage` returns the current organisation's guilds
  the caller may see, by guild and agent, and `GET /api/usage/daily`
  their last 30 days summed ([Usage](usage.md))
- machines: `GET /api/orgs/:id/machines` for members; `POST`,
  `PATCH`, and `DELETE` for owners and admins
  ([Machines](machines.md))
- model providers: `/api/orgs/:id/models`,
  `/api/orgs/:id/model-providers/:provider`, and
  `/api/orgs/:id/default-model` ([Model keys](model-keys.md))

### Policy

The organisation policy (`apps/orchestrator/src/policy/index.ts`)
returns a standing: the organisation's limits, and whether it is
blocked. Each limit is one cap, or none:

| Key | Caps |
|---|---|
| `maxAgents` | Agents, counted by their instances: an agent with one instance counts once, one with three counts three times |
| `maxBrowserAgents` | Agents with **Browser** on, counted by their instances |
| `maxSubscriptionAgents` | Subscription agents, counted by their instances: every agent that holds a harness |
| `maxInstancesPerAgent` | Instances of one agent; 1 when left out, never above 8. Null leaves it to the caps on agents, up to 8 |
| `maxGuilds` | Guilds |
| `maxMachines` | Machines |
| `maxAgentsPerMachine` | Instances on one machine, every agent's counted |
| `maxConcurrentRuns` | Generations at once |
| `monthlyCoachRuns` | Studio and Builder generations a month, counted together |
| `maxMcpServers` | Remote MCP servers the organisation adds of its own |
| `maxToolResultBytes` | The highest [tool result limit](../tools-and-connectors/tools-in-a-run.md#the-tool-result-limit) the organisation sets, in bytes; 262144 when left out, and never above it |
| `monthlyConnectorCalls` | Calls a month on a connector's platform login, by connector slug |
| `coach` | Max output tokens, max tool calls, and max input tokens of one Studio or one Builder generation |

A refusal is 409 `<source> limit reached: <cap>`. A blocked
organisation gets the policy's own refusal on creating an agent or
starting a generation. Core's policy caps nothing, blocks no one,
gives `maxToolResultBytes` 262144, and gives `coach` the Studio and
Builder defaults.

### Deletion

`DELETE /api/users/:id` deletes, in the same transaction, every
organisation with no member and no guild. A guild row refers to its
organisation, so an organisation with guilds is never deleted.

Usage counters are not deleted with the organisation. The
organisation's row stops appearing in usage, and the `global`
counter keeps every call. Core serves no route that lists every
organisation's usage.
