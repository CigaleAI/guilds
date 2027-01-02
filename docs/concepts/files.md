# Files

A file is a sequence of bytes in the [artifact store](artifacts.md):
a report, a dataset, an image, an archive. It is what an agent shares
when the thing it made is not Markdown. Agents share files with tools,
and operators upload and download them in the app.

A file has an [access list](access.md#access-lists-for-notes-collections-and-files),
which decides who reads and writes it, and a home guild, which groups
it in the app's lists, as a [note](notes.md) does. A file's name is
unique in its organisation: one
name is one file. Text that agents and operators read and edit
belongs in a note instead, and structured rows in a
[collection](collections.md).

## When you use it

- An agent produces a PDF, a spreadsheet, or an image another agent
  of its guild or an operator needs: it shares the file, and every
  agent of its guild reads it.
- An agent's file is needed by another guild: an operator gives that
  guild a row on it.
- An operator gives a team a reference file every member may use: an
  upload whose row is the guild.
- Several guilds use one file: an upload whose row is the
  organisation, or one row per guild.
- An agent keeps a file its own later runs need: a file it shares,
  which only it writes and its guild reads until an operator changes
  its access.

## How it works

### Bytes in the store, a row in the table

A file is one row of the artifact store that carries its name, its
description, its media type, its size, and the hash of its bytes. The
bytes themselves sit in the blob store, one object per version. A
file's description is required: it is what other agents search for.

### How far an agent reaches

An agent reaches a file through its access list alone, exactly as
for a note: the agent's own row when it has one, otherwise the better
of its guild's row and the organisation's row. A file an agent shares
starts with that agent at `write` and its guild at `read`. A file an operator uploads starts
with the one row the upload names, the organisation at `write` when
it names none. An operator reads and writes every file that is not
hidden from them
([Access](access.md#access-lists-for-notes-collections-and-files)).

### Home guild

Every file has a home guild, as a note has
([Notes](notes.md#home-guild)): the guild it was made in, or none
when it is the organisation's. A file an agent shares is homed in the
agent's guild. A file an operator uploads in the app is homed in the
guild of the page it is uploaded on; over HTTP, in the guild
`X-Home-Guild` names, or in none. Replacing a file keeps its home,
and no write changes it; deleting an agent of a private guild homes
in that guild every file with no home whose rows named only that
agent, as for a note. The home groups the lists in the app and
hides the file from every operator who cannot see that guild,
whatever its rows say; a file homed in a guild an operator can see is
never hidden from them by its rows. It decides nothing about which agent reaches
the file.

### Between the home and the store

Agents never pass a file's bytes through the conversation. The file
tools move bytes between the agent's [home](agent-home.md) and the
store:

```mermaid
flowchart LR
  H["Agent home<br/>/home/&lt;agent id&gt;"] -- file_put --> S["Artifact store<br/>+ blob store"]
  S -- file_fetch --> H
  O["Operator<br/>the app"] -- upload --> S
  S -- download --> O
```

- `file_put` copies a file from the home into the store under a
  name, with a description. A file of the same name in the
  organisation is replaced when the agent writes it, and its version
  grows by one; the agent is refused when it does not. A missing one
  is created with the agent at `write`.
- `file_fetch` copies a file the agent reads into its home, at
  `shared/<name>` unless the agent names another place. The result is
  that path and the file's description, type, and size, never the
  bytes.
- `file_find` searches names and descriptions.
- `file_delete` deletes a file the agent writes.

The agent then works on a fetched file with a [script](scripts.md),
or with its harness when it is a subscription agent.

### A file in a message

In direct chat, group chat and objective briefs, type `+` at the start
of a word to pick a file. The list starts with recent picks on this
device, then recently updated files. Type letters from the name or
description in order to narrow the results. Use the arrow keys and
Enter or Tab to pick one, or Escape to close the list. Each pick
inserts a reference to the current file by name.

Direct chat and assigned briefs list files the agent can read. Group
chat and unassigned briefs list files available to the guild, marking
those shared with only some agents. A reference leaves permissions
unchanged. An image pasted, dropped or attached in group chat or a
brief is saved in Files with guild read access when sent or saved.
A name collision creates a separate file. Direct chat keeps uploaded
images with the [session](runs.md#attachments).

An agent gives a reader a file by sharing it with `file_put` and
writing the display path the tool returns in its message, as
`[[org/<org_id>/files/<name>]]` or as the destination of a Markdown
link. In a run's conversation and in the group chat, the reference
shows as a chip with the file's name and the link as its own text;
clicking either saves the file, as **Download** does. A path the
operator does not read, or that names no file, saves nothing: a toast
says no file the operator can read is at that path.

A path in the agent's home is not such a link: nobody but the agents
of its machine reaches a home. Wherever the app shows Markdown, a
link opens only when its destination is a web address, a mail
address, a part of the same text, or a shared file's display path;
with any other destination the link's text shows without a link. An
image shows only from a web address, and as its description
otherwise.

### Where a file is not

A file is not searched by its content, only by its name and
description. A file cannot be embedded in a Prompt. The notes browser
does not show it: files have their own view.

## In the app

The agent's **State** tab and the guild's **State** tab each have a
**Files** view beside **Notes**, over the organisation's one set of
files. It lists them in the two sections the notes browser has
([Notes](notes.md#in-the-app)):

- **Guild files**: the files homed in the page's guild, whatever their
  rows. On an agent's page, the page's guild is the agent's.
- **Shared with this guild**: the files homed in another guild or in
  the organisation whose access list has a row for the guild, one of
  its agents, or the organisation. Each one names its home before its
  facts: the guild's name, or **Organisation**.

A file is in one section at most, and a file hidden from the operator
is in neither. Each section has a label with its count, folds open
and closed, and says what it holds when it holds nothing.

- Each section lists its files by name, with description, size, media
  type, who changed it last, and when. The search box filters both
  sections by name and description.
- Each file carries the tag a note carries: on a guild's page **All
  agents · read & write**, **All agents · read**, **Some agents**, or
  **No access**; on an agent's page **Read & write**, **Read**, or
  **No access**.
- A file tagged **No access** is greyed. Clicking it opens its access
  dialog instead of the file. The browser opens the file a link names,
  or else the first file the page reaches; it never opens a greyed
  file by itself. The open file stays open when the list refreshes,
  even when it becomes greyed. A link that names a file the page does
  not list opens no other file: the file pane says **Not listed on
  this page**, and no file is selected.
- An open file shows its provenance strip
  ([Artifact store](artifacts.md#in-the-app)), then its description,
  type, size, version, and display path. Its history holds the changes
  of the files that held this name and that the operator reads
  ([Artifact store](artifacts.md#file-provenance)).
- Its header offers **Access**, **Download**, and a delete button.
  The **Access** dialog is the one notes use, and a greyed file opens
  it too ([Access](access.md#the-access-panel)). A change to the list
  refreshes both sections at once.
- Deleting asks first. Agents that fetched the file keep their
  copies. Every files list refreshes after a delete, refused or not.
- Each file has a box beside it that selects it without opening it;
  clicking the file opens it without selecting it. A selection holds
  only files the list shows: a search that hides a selected file, or
  a refresh that drops it, takes it out, and it stays out when the
  search is cleared. While files are selected, a bar above the
  sections shows how many, **Clear selection**, and **Delete
  selected**. **Delete selected** asks first, naming the count and
  each file, and saying that each file and its bytes are removed for
  every guild and agent it is shared with while agents that fetched
  one keep their copies. Nothing is sent before the confirm. The
  confirm deletes the files it named, one request at a time, each
  through `DELETE /api/files/:file_id`, so the server decides each
  file as it decides a single delete; a second confirm while they run
  sends nothing more. One toast counts the files deleted and another
  names each refused file with the server's reason; neither shows
  when it would count none. Deleted files leave the selection,
  refused ones stay selected to try again, and when the open file is
  deleted the browser opens the first file the page reaches.
- **Upload a file** takes a file, a description of at most 400
  characters, and the file's first access row: a subject and a mode.
  The row starts as the page's guild or agent at `write`; any subject
  and mode can be picked instead. The dialog shows the file's
  **Home**, the page's guild, read only, beside the row. When the
  chosen file's name is the name of a file in the page's sections,
  the dialog shows **Replaces `<name>`**, saying that file keeps its
  home and access list, in place of the **Home** and the access row.
  It refuses an empty file, a file over the organisation's largest
  file, or no description
  before it sends anything. The dialog reads: "A file of the same name in this list is
  replaced and keeps its access list and home; a name another file of
  the organisation holds is refused." It sends the version of the file
  of that name in the page's sections, so it replaces that version, or
  `0` when neither section holds a file of that name. A name another file of the organisation holds
  is then refused with "A file with this name already exists in the
  organisation, outside this list.", and a file replaced since the
  list loaded with "The file was replaced since this list loaded.
  Upload again to replace the new version." Every files list refreshes
  after an upload, refused or not. The media type is the one the
  browser gives.

A download is always a saved file, never a page the browser renders,
whatever the file's media type.

## Rules and limits

| Rule | Value or behaviour |
|---|---|
| Size of one file | the organisation's largest file: 30 MiB until its owners and admins set another, from 1 to 256 MiB, in **Settings**, **General** ([Organisations](organisations.md#the-settings-page)) |
| Live files of an organisation together | 1 GiB |
| Live notes and files per organisation | 10 000 together |
| Name | one file name, no `/` or `\`, not `.` or `..`, no control character, at most 255 characters; unique in the organisation |
| Description | required, at most 400 characters |
| Media type | from the uploader, else from the name's extension, else `application/octet-stream` |
| Starting access | one row: the sharing agent at `write`, or the subject the upload names (the organisation at `write` by default) |
| Home guild | the guild the file is made in, or none; no write changes it; groups the lists and hides the file from operators who cannot see that guild; never decides an agent's reach |
| Download | `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store` |

## Reference

### Tools

| Tool | Parameters | Does |
|---|---|---|
| `file_find` | `query`, `limit` (default 20, at most 100) | Searches the files the agent may read by name and description; an empty `query` lists them by name. Returns `{ files }`, each `{ id, display_path, name, description, mime, bytes, version, author, updated_at, access }` |
| `file_fetch` | `path` (required), `home_path` | Copies the file into the home at `home_path`, default `shared/<name>`. Returns `{ home_path, ...file }` |
| `file_put` | `home_path`, `description` (required), `name`, `mime` | Copies the file at `home_path` into the store under `name` (default its own name): replaces the organisation's file of that name with `write` on it, else creates it with the agent at `write` and its guild at `read`. Returns the display path, which a message links as `[[display path]]` |
| `file_delete` | `path` (required) | Deletes the file. Needs `write` |

Errors:

| Case | Status |
|---|---|
| fetching or deleting a file the agent does not reach | 404 `artifact not found` |
| replacing a file the agent does not write, or deleting one it only reads | 422 `write not allowed` |
| `home_path` outside the home, a link out of it, a folder, or missing | 422 with the reason |
| `file_put` of a file over the organisation's largest file | 422 `file_path is larger than <bytes> bytes` |
| an empty file | 422 `file is empty` |
| the organisation's files would exceed 1 GiB | 422 `file storage limit reached` |
| the organisation already holds 10 000 live notes and files | 422 `artifact limit reached` |

Crossing tool families fails with a 422 that names the right tool:
`note_get` on a file is `use file_fetch for files`, and `note_delete`
on a file is `use file_delete for files`.

A successful put or delete publishes `guild.artifacts.changed` to
the guilds an operator's upload or delete of that file is published
to (below): the file's private home alone, otherwise its home and the
guilds in its scope.

### Access list

A file's access list is its `artifact_access` rows with `target_kind`
`file` and the file's id. Operators read it with
`GET /api/files/:file_id/access` and replace it with
`PUT /api/files/:file_id/access`. Each change is logged against the
file ([Access](access.md#access-lists)). Deleting the file deletes its
rows.

### App routes

| View | Route |
|---|---|
| Agent's files | `/guilds/<guild_id>/agents/<agent_id>/state/files?path=<display path>` |
| Guild's files | `/guilds/<guild_id>/state/files?path=<display path>` |

`?path=` is optional. It opens that file first, in whichever section
lists it, greyed or not. A path neither section lists opens no file;
the file pane says **Not listed on this page**.

### HTTP

```text
GET    /api/org/files                every file of the organisation the caller may read, by name
POST   /api/org/files                the bytes as an application/octet-stream body; X-Filename and X-Description headers, URI-encoded, an optional X-Mime, an optional X-Expected-Version, optional X-Access-Type, X-Access-Id, and X-Access-Mode, and an optional X-Home-Guild
GET    /api/guilds/:guild_id/files   { own, shared }: the guild's page, by name
GET    /api/agents/:agent_id/files   { own, shared }: the agent's page, by name
GET    /api/files/:file_id           the bytes, as a download
DELETE /api/files/:file_id           204
```

An upload answers the file in the shape `file_find` gives. A listing
gives each file `{ id, display_path, name, description, mime, bytes,
version, author, updated_at, home, viewer_mode }`: the `file_find`
shape without `access`, with `home`, `{ id, name }` of its home guild
or null for the organisation's, and the page viewer's `viewer_mode`,
as notes have them ([Notes](notes.md#http)). The guild and agent
routes answer the page's `own` and `shared` sections, which hold the
files the notes routes' sections hold for notes. `file_find` keeps
its own shape. An upload is
201. A file of the same name in the organisation is replaced, and
keeps its access list and its home. `X-Expected-Version` is a whole number: `0`
means the file must not exist yet, and a live file of that name is
409 `artifact already exists`; any other value must be the live
file's version, else 409 `version conflict`; left out, the upload
replaces a file of that name unchecked. Another value is 422
`X-Expected-Version must be a whole number`. The upload dialog sends
the version of the file of that name in the page's list, or `0` when
the list holds none. A new file starts
with the row the three `X-Access-*` headers name, a subject type
(`org`, `guild`, or `agent`), its id, and a mode; without them the
organisation writes it. Some of the three without the others is 422
`X-Access-Type, X-Access-Id, and X-Access-Mode go together`, and a bad
row is 422 with the message the access routes give, prefixed
`access: `. A new file is homed in the guild `X-Home-Guild` names;
without it, or empty, the file is the organisation's. The upload
dialog sends the page's guild. A replaced file keeps its home,
whatever `X-Home-Guild` names. An `X-Home-Guild` naming a guild that
does not exist, is outside the organisation, or is a private guild
the caller does not operate is 404 `unknown guild`, and so is a guild
deleted between that check and the file's insert. An upload without `X-Filename` or `X-Description` is 422
`X-Filename and X-Description are required`. An upload over the
organisation's largest file is 422 `file exceeds <n> MiB`, refused
before its body is read when it declares its length, and an empty one
422 `file is empty`. The
guild and agent routes need a guild the caller can see; the
organisation routes need organisation membership. A file hidden from
the caller, by its rows
([SEC-55](../architecture/security-register.md#sec-55--a-notes-or-a-files-reach-came-from-its-owner-as-well-as-its-access-list))
or by its home
([SEC-57](../architecture/security-register.md#sec-57--an-operator-could-see-a-private-guilds-notes-and-files-through-an-organisation-row)),
is left out of every listing and is 404 by every route.

An upload or a delete publishes the file's change to each guild whose
page lists the file: its home guild, and each guild in its scope,
which is every guild of the organisation when its access list has an
organisation row, otherwise each guild a row names, through a row for
the guild or for one of its agents. A file homed in a private guild
is announced to that guild alone. The guilds come from every row of
the list, those of guilds hidden from the uploader included. A
replaced access list publishes it the same way, to the guilds named
before the change and those named after.

### Storage

A file's display path is `org/<org_id>/files/<name>`.

A file is an `artifacts` row with `kind` `file`, no `agent_id`, `path`
`files`, a `key` that is its name, a `title` that is its description,
`mime`, `bytes`, and a `content_hash` that is the sha256 of its bytes.
Its `origin_guild_id` is its home guild, null for the organisation's.
The name is unique among the organisation's live files. Its search
document is the name and description. Deletion sets `deleted_at` and
removes the bytes; the tombstone keeps its access rows and its home,
so a file hidden from an operator stays hidden once deleted.
Deleting a private guild removes, live or deleted, with its change
history, every file homed in it and every file with no home whose
rows named only the guild or its agents; deleting another guild
leaves its files to the organisation. Deleting an agent removes only
its rows, after an agent of a private guild has homed in that guild
the files with no home that only its rows reached
([Access](access.md#access-lists)). A live file removed with its
guild keeps its bytes in the blob store
([SEC-46](../architecture/security-register.md#sec-46--deleting-an-agent-a-guild-or-an-organisation-leaves-its-files-bytes-in-the-blob-store)).

The bytes sit in the blob store under
`<org_id>/files/<artifact id>/v<version>`. A replace writes the new
version's object before the row changes, and removes the previous
version's object after. A delete removes the live version's object
after the row is marked deleted.

Code: `apps/orchestrator/src/artifacts/files.ts`,
`apps/orchestrator/src/artifacts/operator-files.ts`,
`apps/orchestrator/src/db/artifact-lists.ts`,
`apps/orchestrator/src/toolbox/file.ts`,
`apps/orchestrator/src/http/file-routes.ts`,
`apps/orchestrator/src/lib/blob-store.ts`.
