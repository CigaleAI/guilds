# Studio proposals

A proposal is a change the [Prompt Studio](prompt-studio.md) coach
asks the operator to make to a live guild, outside a Task. The coach
can propose a change to an agent's [Memory](memory.md), a
[note](notes.md), the guild's short description and description, a
[collection](collections.md), a [routine](routines.md), or what one
agent is offered ([access](access.md)). It can also ask for read
access to one login, and propose one write to Notion. Task changes are drafts: the operator publishes
them from the agent's **Draft** tab, and a turn waits on them like on
a proposal.

Each proposal shows in the coach chat as a card, and wherever the
change lands in the workspace. The coach writes nothing. The operator
applies or declines each one, and Studio then writes as the operator.
A [Notion write](#notion-writes) is the one proposal that changes
something outside the guild.

## Why it exists

The coach diagnoses from evidence, but the operator owns the guild. A
proposal lets the coach name the exact change, with its effect, while
every write stays an operator decision. A proposal also refuses to
apply over a change someone made after the coach read the target, so
nothing is overwritten by accident.

## How it works

```mermaid
flowchart LR
  C[Coach reads the target] --> P[Proposal card, turn pauses]
  P -->|Apply| W[Studio writes as the operator, if the target is unchanged]
  P -->|Decline| N[Nothing changes]
  W --> R[Coach continues with one reply]
  N --> R
```

1. The coach reads the live target and proposes the complete new
   content, with a reason. It issues a turn's drafts and proposals in
   one step.
2. The turn pauses at the end of that step. The card shows the live
   text beside the proposal.
3. The operator applies or declines. Apply refuses when the target
   changed since the coach read it; the card then shows as stale. A
   draft is published, edited and published, or discarded.
4. The coach waits until every request of the turn is decided, wherever
   it was decided. Then it continues with one reply that lists each
   decision.

### Login requests

A session starts with no access to outside data. The coach may ask for
read access to one login (a connection to an external service). The
operator grants or declines it from a card, or from **Logins** in the
workspace header. The answer is kept on the request. With a grant, the
coach may call only that login's read-only tools. A login card counts
toward the turn's answers like any other card.

How long a grant lasts depends on the login:

| Login | A grant lasts |
|---|---|
| The platform's Notion connector | For your current request: until your next message to the coach, or until the login is connected again |
| Any other | For the session |

Your current request is your latest message and everything the coach
does for it. The turns that follow your decisions on its cards belong to
the same request. A new message is a new request, and the coach asks
again.

### Notion writes

Read access never includes writes. On a Notion login your current
request already reads through, the coach may propose one write at a time:

- **Create a page**: one child page under one page, with a title and
  Markdown content.
- **Append**: Markdown at the end of one existing page.

The card shows the login and its account, the operation, the id of the
page, the whole title and content, and the reason. **Allow once** sends
exactly that to Notion, one time. It writes immediately, outside
Guilds, and discarding the session does not undo it. **Decline** sends
nothing.

A write then reads as one of these, also after a reload:

| State | What it means |
|---|---|
| Succeeded | Notion named the page it wrote |
| Failed | The write was not sent, or Notion refused it; nothing was written |
| Uncertain | The answer was lost or not understood. The write may have happened: check Notion before asking for it again |
| Declined | The operator said no |
| Expired | Access unavailable: before the write was sent, you sent a new message, the login was disconnected or connected again, its read access was taken back, or the session ended. Nothing was written |

The [guild builder](guild-builder.md#connected-workspaces)'s coach
proposes Notion writes the same way.

## In the app

### Where a request shows

Every request of the coach's latest turn is one pending item. It shows
in four places, and deciding it in any of them clears it from all:

| Place | What it shows |
|---|---|
| Header | **N to approve** opens a tray grouped by section. Each item has **Show**, its apply button (**Publish** for a draft, **Grant** for a login), and **Decline** (**Discard** for a draft), with **Apply all** and **Decline all** under them |
| Section bar and agent tabs | A count on each section and each agent; a dot on the agent tab that holds the item |
| The item | Its card above the view it changes: an agent's **Memory** or **Routines** tab, the guild's overview, **State**, or **Tools** |
| Coach chat | The cards of the turn, each with **Show**; the chat's header reads **Waiting on N decisions** |

| Request | Section | Lands on |
|---|---|---|
| Task draft | Agents | The agent's **Draft** tab |
| Memory edit | Agents | The agent's **Memory** tab |
| Routine create, edit, delete | Agents | The agent's **Routines** tab, at the routine |
| Note or table create, edit, delete | State | The item in the list |
| Access change | Tools | **Tools** |
| Guild text | Guild | The overview |
| Login request | Logins | The **Logins** popover |
| Notion write | Notion | Its card in the chat and in the tray, which both show it whole |

**Apply all** never grants a login, never allows a Notion write, and
never applies an access change that widens what an agent can do: each
of those needs its own answer, and **Apply all** says how many it left. **Decline all** declines
every open request. When the last request is decided in the open
page, the coach's reply goes out by itself. If it fails to send, or
the turn was settled before the page opened, **Continue** sends it,
however late the page loads the session, its messages, or its drafts.
The page reads all three from the server each time it opens. Until
each read succeeds, a decision it learns of waits for **Continue**: a
copy kept from an earlier visit, or a refresh that failed, never sends
the reply.

### Cards

A card is titled by its target: `<agent> · Memory`,
`<agent> · access`, `<name> · table`, `<agent> · <routine>`, the
note's title, or `<guild> · <fields>` for the guild's text. It shows
the coach's reason, the added and removed line counts, and the base
version. While it is pending, it shows the live text beside the
proposal as a diff (one per changed field for the guild's short
description and description). Its apply button and **Decline** each
resolve that one request. A card whose target changed since shows as
stale, and can only be declined.

While more than one card of a turn is open, a line under the cards
counts what is left, with **Apply all** and **Decline all**. They
resolve the open requests in turn; a refused apply, such as a stale
one, stops the rest. A draft card shows the draft's number, base
version, and outcome; its diff and **Publish**, **Edit**, and
**Discard** are in the agent's **Draft** tab.

| Proposal | What the card shows | Apply button |
|---|---|---|
| Memory, note edit, guild text | A diff of the live text and the proposal | **Apply edit** |
| New note | Its full text as added lines, and who reads and writes it: the one agent, or the source guild's agents | **Create note** |
| Deleted note | Its text as removed lines, and the agents whose Task embeds it (applying fails until none does) | **Delete note** |
| Collection | The collection before and after as text: a header with the owner, the purpose, one line per column, then its access: the organisation's row when it has one, the source guild's row, one line per member row, and the rows outside the guild | **Create table**, **Delete table**, or **Apply edit** |
| Routine | The routine before and after as text: the agent, the description, the timing in words, whether it is paused, and the instruction | **Create routine**, **Delete routine**, or **Apply edit** |
| Access | The agent's access before and after as text: one line per native tool, and one per connection with a line per connection tool. A change that widens access says it is decided on its own | **Apply edit** |
| Login | The server, its account, and the scope of the login | **Grant read access** |
| Notion write | The login and its account, the operation, the page id, the whole title and content, and the reason | **Allow once** |

Collection, routine, and access cards also list what applying does:

- **Collection**: which columns leave or move, in how many records;
  which stored values stay as they are after a retype; a column that
  becomes required or unique; a renamed collection whose old name
  Tasks still carry; who outside the guild reaches it.
- **Routine**: when the agent wakes; a new instruction reaching later
  wake-ups only; a pause or resume; the next wake-up planned again
  from the apply; the guild's routines being off.
- **Access**: each line says on or off, whether the agent sets it
  itself, and whether a connection tool changes data. The card says
  from which run the change takes effect, and names each connection
  tool it gives back that can change data.

### Logins popover

**Logins** in the workspace header lists every login reachable from
the guild (platform, organisation, guild, and agent logins) and grants
or revokes each one. A grant is for reading only. A Notion login is
granted for the current request, and only while the coach's request to
read it waits; any other login is granted for the session.

## Rules and limits

| Rule | Behaviour |
|---|---|
| Writes by the coach | None; the operator applies each proposal |
| Targets | Memory, notes (create, change, delete), the guild's short description and description, collections (create, change, delete), routines (create, change, delete), one agent's access |
| Never a proposal | Tasks (those are drafts), scripts, records, agent configuration |
| A changed target | Apply is refused (409); the card shows as stale |
| A request | Resolves once, and records who resolved it |
| A turn | Pauses at the end of the step that made a request; continues once every request of the turn is decided |
| **Apply all** | Skips login grants, Notion writes, and access changes that widen |
| Access | Agent-level only; the guild's and the organisation's settings stay as they are |
| Collections | The source guild's own: create, change, delete. The organisation's: add columns and change the rows of the source guild and its live members. Another guild's own: out of reach |
| Outside data | Only through a granted login, only its read-only tools; a result is capped at 64 KiB |
| A Notion grant or card | Counts only for the request, operator, organisation, session, and sign-in it was made for |
| Notion writes | Create one child page, or append to one page; each allowed once, never sent again. No other edit, deletion, move, property, database row, or permission change |
| A Notion write's size | Title 200 characters, content 32 KiB, reason 500 characters. Text with control or invisible characters is refused |

## Reference

### Edit requests

`studio_edit_memory(agent_id, content, base_version, reason)`,
`studio_edit_note(action: "edit", display_path, content, base_version,
reason)`, and `studio_edit_guild(about?, description?, reason)` each
take the complete replacement text.

The handler checks reach, the byte cap (and the guild field length
limits), and that `base_version` matches the live version. Reach is
read as the operator, with the private guilds they do not operate
hidden: a note or a file hidden from them, by its rows or by its home
guild, is out of reach ([Prompt Studio](prompt-studio.md#tools-1)). It writes
nothing. Its result is a `studio_edit_request` widget with
`await_operator`, the target, base and proposed hashes, and line
counts. The proposed text stays in the tool call arguments. The card
reads the live text and the proposal through `GET …/edits/:seq`.

`studio_edit_note` takes notes only. Memory has its own tool.
Tasks, scripts, objects, and records are refused.

Apply re-reads the live content and refuses with 409 when its hash no
longer matches the base. Otherwise it writes as the operator under the
session lock:

- Memory and notes go through `writeMemory` / `writeNoteAt` with the
  expected version, so they produce a memory revision and a
  `file_changes` row that carries the edit tool's call id and name.
- The guild goes through `updateGuildText` and refreshes the session's
  `source_guild_snapshot`, so the next turn's system message holds the
  new text. Guild text keeps no content history; its change log
  records who changed which field.

Every change an apply writes, to a file, a table, a routine, access,
or the guild's text, records the session and the sequence of the coach
message that proposed it (`studio_session_id`, `studio_seq`), so its
history links back to the card
([Artifacts](artifacts.md#configuration-change-log)).

The resolution is stored on the tool message as `metadata.edit_status`
(`applied` | `declined`), `edit_resolved_at`, `resolved_by_user_id`,
and `edit_version`. A request resolves only once.

### Note requests

`studio_edit_note(action: "create", agent_id?, key, title?,
content, reason)` and `studio_edit_note(action: "delete", display_path,
base_version, reason)` return the same widget with `kind: "note"` and
`action` (`create` or `delete`).

- `key` is a `.md` file name with no folders, and names one note
  across the organisation. The new note is homed in the source guild
  ([Notes](notes.md#home-guild)) and starts with one row: the
  source guild at `write`, or, with `agent_id` (a live member of the
  source guild), that agent at `write` alone. A bad `agent_id` is 422
  `agent_id must name a live agent of the source guild`.
- A create targets the display path the note will have and binds the
  fact that no note is live there. A note already there is refused with
  a pointer to the `edit` action. Apply writes it as the operator
  through `writeNote`, with an expected version no live note has, so a
  note written meanwhile is a 409 rather than overwritten.
- A delete takes a note in the session's reach, and binds the note's
  content hash. Apply deletes
  through `deleteByDisplayPath`, which refuses with 409 while any Task
  in the organisation embeds the note.

Publishing a Task draft that embeds a note not yet created is refused,
so a note proposed in the same turn is applied first.

### Access requests

`studio_edit_access(agent_id, native_tools?, connections?,
connection_tools?, reason)` returns the same widget with
`kind: "access"`. Each map sets one entry to `on`, `off`, or `inherit`:

- `native_tools`: a native tool name. `report_issue` and the browser
  tools are not bindings.
- `connections`: a connection id the agent resolves; the setting
  applies to that connection's server.
- `connection_tools`: a tool listed on one of the agent's connections.

`on` and `off` write the agent-level binding, keeping the connection a
server binding already names; `inherit` deletes it. A setting the agent
already holds is not a change, and a request that changes nothing is
refused. The widget carries `edit.changes`, one `{ kind, id, label,
setting }` per binding it writes, and `edit.widens`, true when the
access after the change turns on a native tool, connection, or
connection tool the agent cannot use today. The widget
binds a hash of the agent's resolved access
rendered as text, so a binding moved at any scope since makes the
request stale and apply a 409 (`apps/orchestrator/src/studio/access.ts`).
The browser, harness, scripting, and memory switches are agent
configuration, outside these requests. Access to notes and
collections is set on each item's access list, outside these
requests too; a collection request changes the rows of the source
guild and its members ([Collection requests](#collection-requests)).

### Collection requests

`studio_edit_collection` takes an `action` and returns the same widget
with `kind: "collection"` and that `action`:

- `create(name, purpose, columns, scope?, access?, reason)`
- `edit(collection, base_updated_at, name?, purpose?, columns?,
  access?, reason)`
- `delete(collection, reason)`, for one of the source guild's own
  collections


- `scope` is `guild` (the default: the source guild owns the
  collection and starts at `write`) or `org` (the organisation starts
  at `read`).
- `columns` follows the column dialect of
  [Collections](collections.md). On an edit it is the complete list. A
  renamed column carries `rename_from`.
- `access` changes only the rows it names on the collection's access
  list: `guild`, the source guild's row (`read`, `write`, or `none`,
  which removes the row), and `agents` (`{ agent_id, mode }` with
  `read`, `write`, `none`, or `inherit`, which removes the agent's own
  row). Those subjects are the source guild and its live members. The
  organisation's row and the rows of other guilds and their agents
  are shown and never changed.
- `scope` and `access` are read before anything else the request
  names is checked.
- An edit must carry the `updated_at` the coach read and change
  something. A name already taken is refused.
- On an organisation collection, an edit keeps the name, the purpose,
  and every current column unchanged and in its order; it may add
  columns and change `access`. Anything else, and a delete, is refused
  with 422.
- A collection of another guild is out of Studio's reach: naming one is
  refused with 422 as an unknown table.

The widget targets the collection by id (null until a create is
applied) and binds a hash of its name, purpose, scope, columns, and
source-guild access. Apply re-reads the collection by id and refuses
with 409 when the hash no longer matches. Then it writes as the
operator through the artifact store: create, update, or delete the
collection, then each access row it changes, each logged against the
collection ([Access](access.md#access-lists)).

### Routine requests

`studio_edit_routine` takes an `action` and returns the same widget
with `kind: "routine"` and that `action`:

- `create(agent_id, cron? | window?, description, instruction,
  paused?, reason)`
- `edit(schedule_id, cron? | window?, description?, instruction?,
  paused?, reason)`
- `delete(schedule_id, reason)`


- `agent_id` names a live member of the source guild. `schedule_id`
  names a routine of one, from `studio_list_routines`.
- `cron` and `window` follow the timing rules of
  [Routines](routines.md); a request passes at most one. A create
  needs one, and an edit that passes one replaces the timing.
- A field an edit leaves out keeps its live value. An edit that
  changes nothing is refused.
- A create with `paused: true` starts paused.

The widget targets the routine by `schedule_id` (null until a create
is applied) and binds a hash of its agent, timing, description,
instruction, and pause. A fire moves the planned wake-up, not that
hash. Apply reviews the routine again and refuses with 409 when the
hash no longer matches. Then it writes as the operator through the
schedule service: create, `Schedules.update`, or delete
(`apps/orchestrator/src/studio/routines.ts`). The apply publishes
`agent.routines.changed` on the guild's stream.

### Connection grants

The coach asks with
`studio_request_connection_access(connection_id, reason)`. The tool
result is a `studio_connection_access` widget with `await_operator`,
so the generation pauses. `POST …/logins/:seq` answers it, and the
answer goes into the turn's one continuation message.

For a login of the platform's Notion connector, the card is bound and
the grant is read from it ([Notion authority](#notion-authority)). For
any other login, a grant adds the login to the session, and either
answer is stored on the tool message as `metadata.access_status`
(`granted` | `declined`), `access_resolved_at`, and
`resolved_by_user_id`. Such a login granted from the **Logins** popover
also counts as granted.

### Notion authority

Both coaches' Notion access cards and write proposals are `version` 2.
Each holds what it is bound to, beside what the operator reads:

| Field | Value |
|---|---|
| `surface`, `session_id`, `seq` | The coach, the session, and the message of the card |
| `request_seq` | The message that made the operator's current request |
| `org_id`, `requested_by_user_id` | The session's organisation and operator |
| `login_generation` | The SHA-256 digest of the login's generation |
| `grant_seq` | On a write proposal, the access card whose grant it was proposed under |

The answer to an access card is `metadata.notion_access`: `version` 2,
`status` (`granted` | `declined` | `withdrawn`), `decided_by_user_id`,
and `decided_at`. A card that can no longer be answered is returned with
the `status` `expired`, which is not stored.

**The current request** is the session's latest user message that is
neither a pin (`source` `studio_focus`) nor a continuation (`source`
`continuation`). Any message with `content` starts a new request.

**A continuation** goes on with the current request once every card of
the last turn is decided: an edit, a Task draft, a login request, or a
Notion write. The app sends `{ "continuation": true }` to
`POST …/messages`, without `content`. Under the session's lock the server
writes the reply the coach reads from the decisions stored for the cards
after the last user message, one line each, and stores it as the user
message. The server alone writes that reply; the app tracks each card's
outcome and whether the turn is ready to continue. A continuation is
refused, and nothing is recorded or started:

| Status | When |
|---|---|
| 422 | It carries `content` |
| 409 | A card of the last turn waits on the operator, or its write is being sent |
| 409 | The last turn has no decided card, as when it was already continued or a message followed it |

**A login's generation** is an opaque value under the key
`login_generation` of `mcp_connections.settings`
([Login generation](../tools-and-connectors/connectors.md#login-generation)).

A card or a grant has authority only while every field above matches the
session, its current request, and the login as it is stored. It is
checked when:

- the coach calls a read-only tool or proposes a write
- the operator answers an access card or allows a write, under the
  session's lock
- the call is sent: `McpService.callTool` and `McpPool.callOnce` compare
  the generation of the login row they sign the call with, and refuse a
  different one before anything is sent

An access card or a write proposal of `version` 1 or none, an
`access_status`, and a Notion login in
`studio_sessions.granted_connection_ids` carry no authority on Notion. A
Notion grant is never added to `granted_connection_ids`.

### Draft requests

`studio_create_task_draft` returns a `studio_task_draft` widget with
`await_operator`, the agent (`id`, `name`), the `draft_id`, and the
`rationale`, beside the draft itself. The operator's edits to the
draft keep its `created_message_seq`, so the request follows the
newest version. A draft the coach replaces in the same turn needs no
answer. Discarding stores `discarded_by_user_id`; publishing stores
`published_by_user_id` ([Prompt Studio](prompt-studio.md)).

`studio_call_connection_tool(connection_id, tool, arguments)` proxies
one call through the orchestrator's MCP pool on a granted, connected
login. The tool must be listed on that connection and pass
`isReadOnlyRemote` (`apps/orchestrator/src/connectors/servers.ts`):

- default-off tools are refused
- a tool the connector's manifest lists is readable unless it is
  `mutating`
- a listed tool marked `readOnlyHint` is readable on a verified
  connector; on any other the hint does not count
- any other tool is classified by the verbs in its name

The result is redacted against that connection's credentials, capped at
64 KiB, and wrapped as untrusted evidence. A failed call's message is
redacted the same way. The credentials are every one the call used, a
renewed token included, and those the login stores before and after the
call (`redactionsAfterCall` in `apps/orchestrator/src/mcp/service.ts`).

A grant on a login that is not of the platform's Notion connector lives
on `studio_sessions.granted_connection_ids` and ends with the session.

### Notion write proposals

`studio_propose_notion_write(connection_id, operation, target_id,
title?, content, reason)` and `builder_propose_notion_write` take the
same arguments. `operation` is `create_page` or `append`; `target_id`
is a Notion page UUID, not a URL; `title` belongs to `create_page`
only. Without a read grant on the login the tool answers
`access_required`. A proposal is refused when:

- the login's server is not the platform's own `notion` connector: an
  organisation's server is not, whatever its name
- the login does not list the tool the write is sent with
- a field is empty, too long, or holds characters a review cannot show
- the content holds a `<page>`, `<database>`, or `<data-source>` tag

The result is a `notion_write_proposal` widget, `version` 2, with
`await_operator`. It holds the `surface`, `session_id`, `seq`,
`generation`, and the rest of its
[binding](#notion-authority); the `connection`; the `write`
(`operation`, `target_id`, `title`, `content`); the `reason`; the
`state`; `decided_by_user_id` and `decided_at`; and the `outcome`
(`message`, `page_id`, `page_url`, `evidence`).

Only `evidence` holds Notion's words. `message` is one of the box's own
sentences. `page_id` is the checked id of the page: the one Notion named
for a create, the `target_id` for an append. `page_url` is
`https://www.notion.so/<id>`, the id in lowercase without dashes, for a
created page, and null for any other outcome. No part of an address
Notion returns is used.

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> declined: Decline
  pending --> expired: request, session, or access gone
  pending --> approved_sending: Allow once
  approved_sending --> succeeded: Notion names the page
  approved_sending --> failed: not sent, or definite refusal
  approved_sending --> uncertain: answer lost or not understood
```

**Allow once** works in this order:

1. Under the session's lock, the operator's membership, the session,
   the proposal's binding, the read grant, the login, its connector, and
   the tool are read again. If any no longer holds, the proposal is
   `expired` and nothing is sent.
2. Under the same lock, the pending proposal becomes `approved_sending`
   with who allowed it and when. A second decision is 409 and sends
   nothing.
3. The stored write is sent once. A decision carries no content, so
   what is sent is what was shown.
4. Notion's answer, or its error, is redacted against every credential
   the call used and those the login stores before and after it. The web
   addresses in it lose their user, query, and fragment. It is then
   capped at 2 KiB, escaped, and kept as untrusted evidence.

A pending proposal whose request, session, or access is gone becomes
`expired` when the messages are read. One still `approved_sending` after 10
minutes becomes `uncertain`.

The orchestrator sends an allowed write at most once
(`McpPool.callOnce`). It first reads the login again, refuses one of
another generation, starts a new MCP
session, and renews the login's token when it has expired or the server
refuses it. Then it sends one `tools/call`. No answer to that call, a
401, a lost session, or a redirect included, sends it again.

What comes back settles the write:

| State | What came back |
|---|---|
| `succeeded` | A result that names the page and is not marked `isError` |
| `failed` | A Notion error whose code rejects the request, such as `validation_error` or `object_not_found`; a JSON-RPC error -32600, -32601, or -32602; or an HTTP 4xx other than 408 and 429. Also any failure before the call is sent: a disconnected login, one connected again since the approval, a failed token refresh, or a session that does not start |
| `uncertain` | Anything else: a timeout, a closed connection, a redirect, a 5xx, any other JSON-RPC error, or a result that names neither the page nor such a refusal |

The server builds the remote call itself:

| Operation | Notion MCP tool | Arguments |
|---|---|---|
| `create_page` | `notion-create-pages` | `{ parent: { page_id }, pages: [{ properties: { title }, content }] }` |
| `append` | `notion-update-page` | `{ page_id, command: "insert_content", content, position: { type: "end" } }` |

These shapes are assumptions about Notion's hosted MCP server; the tests
run against a fake one. The arguments of `append` are the less certain:
Notion documents `insert_content` with a `position` for its REST API,
not for this tool. Success is read from `{ pages: [{ id }] }` for
a create and `{ page_id }` for an append. An answer of any other shape,
an asynchronous task included, is `uncertain`.

### HTTP

```text
GET    /api/studio/sessions/:id/edits/:seq
POST   /api/studio/sessions/:id/edits/:seq          { decision: "apply" | "decline" }
POST   /api/studio/sessions/:id/logins/:seq         { decision: "grant" | "decline" }
POST   /api/studio/sessions/:id/notion-writes/:seq  { decision: "allow_once" | "decline" }
GET    /api/studio/sessions/:id/connections
PUT    /api/studio/sessions/:id/connections/:connection_id   { granted: true | false }
```

- `GET …/edits/:seq` returns the live text and the proposal of the
  request at that message.
- `POST …/edits/:seq` resolves it. Another `decision` is 422; a stale
  target is 409.
- `POST …/logins/:seq` answers the login request at that message and
  returns the session. Another `decision` is 422; a message that is
  not a login request is 404; an answered or expired request is 409.
- `POST …/notion-writes/:seq` decides the Notion write proposed at that
  message and returns the proposal, once Notion answered when it was
  allowed. Another `decision` is 422; a message that is not a proposal
  of this session is 404; a proposal no longer pending is 409.
- `GET …/connections` lists every login reachable from the source
  guild: platform, organisation, guild, and live-member scope. Each has
  `granted`, `grant_lasts` (`request` | `session`), and `grantable`.
- `PUT …/connections/:connection_id` grants or revokes one: `granted`
  is a boolean, and left out grants. The connection must be reachable
  from the source guild and `connected`. Granting a Notion login answers
  the coach's waiting request, and is 409 when none waits. Revoking one
  expires the writes proposed under it.
- A body that is not a JSON object, or a field of another type, is 422
  naming the field, before the request's user is identified.

### Storage

An edit or login request is a `studio_messages` tool row whose
resolution is in its metadata.

Reading an edit request back checks the row's content once against
the widget's schema: one shape per `edit.kind` (`memory`, `note`,
`guild`, `collection`, `routine`, `access`), and for `note` one for a
body edit and one for a create or delete, which carries `action`. A
row whose content does not match is not an edit request (404). Viewing
and applying read the target, hashes, and action from the parsed
request. A login request is read back the same way: its content is a
`studio_connection_access` widget whose `connection` carries a string
`id`, or the row is not a login request (404).

A Notion write lives in the content of its own tool row, its state and
outcome included. The row counts only when the tool that made it is the
surface's own and the `surface`, `session_id`, and `seq` it holds are
those of the row.

### Code paths

| Path | What it holds |
|---|---|
| `apps/orchestrator/src/studio/edits.ts` | Memory, note body, and guild requests, and reading and applying every edit request |
| `apps/orchestrator/src/studio/edit-answers.ts` | An edit request as the operator reads it from a session's log, the apply or decline that answers it once, and what an applied edit announces |
| `apps/orchestrator/src/studio/edit-request.ts` | The request an edit tool returns instead of writing: its reason, content limit, line counts, and widget, with the widget's schema keyed on `edit.kind` and its parse from a tool row |
| `apps/orchestrator/src/studio/note-edits.ts` | Note requests: the note a body edit replaces, and notes created or deleted |
| `apps/orchestrator/src/studio/access.ts` | Access requests |
| `apps/orchestrator/src/studio/tables.ts` | Collection requests read from the coach's arguments, their review and its wording, and collection evidence |
| `apps/orchestrator/src/artifacts/guild-tables.ts` | `planGuildTableChange`: the rules a collection request follows and what it writes; `guildTableEditEffects`: what a collection edit does to its records and readers |
| `apps/orchestrator/src/artifacts/access-lists.ts` | `planGuildAccess`: the access rows a collection request changes |
| `apps/orchestrator/src/studio/routines.ts` | Routine requests |
| `apps/orchestrator/src/studio/connections.ts` | Connection grants and the answers to login requests |
| `apps/orchestrator/src/notion-access/` | A Notion card's authority: its binding and the current request (`binding.ts`), and the access cards and their answers (`cards.ts`) |
| `apps/orchestrator/src/conversation/connection-reads.ts` | `callConnectionTool`: the read-only proxy both coaches call |
| `apps/orchestrator/src/notion-writes/` | A Notion write: its shape and limits (`proposal.ts`, `validation.ts`), its place in a session's log (`ledger.ts`), its authority (`authority.ts`), the cards of the last turn and where each stands (`continuation.ts`), the decisions in the words the coach reads (`decision-lines.ts`), the remote call (`remote.ts`), and what the answer means (`outcome.ts`) |
| `apps/orchestrator/src/studio/continuation.ts`, `apps/orchestrator/src/builder/continuation.ts` | The reply each coach is continued with |
| `apps/orchestrator/src/studio/notion-writes.ts` | Allowing and declining a Studio session's Notion writes |
| `apps/orchestrator/src/connectors/servers.ts` | `isReadOnlyRemote`, `isPlatformNotion`, `isVerifiedNotion` |
| `apps/web/src/api/types/studio.ts`, `apps/web/src/api/wire.ts` | Each request as the app reads it from its tool result, and `parseStudioWidget`, which reads it from the result's text |
| `apps/web/src/features/studio/pendingModel.ts` | The turn's requests: where each lands, where it stands, and its outcome |
| `apps/web/src/features/studio/approvals.ts` | Deciding requests from anywhere, and continuing the coach once they are decided |
| `apps/web/src/features/studio/ProposalCards.tsx`, `ApprovalTray.tsx`, `chatModel.ts` | The cards and the header tray, and each request's title and apply button by kind |
| `apps/web/src/features/coach/NotionWriteReview.tsx`, `notionWriteModel.ts` | The review of a Notion write both coaches show, its words, and where the write stands |
