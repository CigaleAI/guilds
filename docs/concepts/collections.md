# Collections

A collection is a set of typed records that an operator defines and
agents fill. It is like a small spreadsheet: the operator declares
the columns, and each record is one row of values that fit them. A
lead list, a queue of work items, or a log of published posts are
collections.

Collections live in the organisation's [artifact store](artifacts.md).
A collection belongs either to the whole organisation or to one
guild. Its [access list](access.md#access-lists-for-notes-collections-and-files)
decides which agents read it and which write it. Agents read and
write records with record tools. They never
create, change, or delete a collection itself. Long-form text belongs
in a [note](notes.md) instead.

The app calls a collection a **table**: the **Tables** page and its
**New table** button, **Tables** for the record tools on the Tools
view, and **Insert › Table** and **Insert › Column** in the Prompt and
note editor.

## When you use it

- Agents produce or consume many items of the same shape: leads,
  tickets, articles, prices.
- Agents hand work to each other: one adds a record with a status,
  another finds the records in that status.
- A routine picks up what changed since it last fired
  ([Routines](routines.md)).
- An operator wants to browse, filter, or export what agents found.

## How it works

### The operator defines it, agents fill it

```mermaid
flowchart LR
  Op["Operator<br/>Tables page"] -->|"creates, edits columns,<br/>sets the access list"| C["Collection<br/>name, purpose, columns"]
  C -->|"listed in State"| Ag["Agent"]
  Ag -->|"record_add / record_update<br/>record_remove"| R["Records"]
  Ag -->|"record_search / record_list"| R
  R --- C
```

The operator creates a collection on the **Tables** page, or
applies a Prompt Studio coach's proposal
([Studio proposals](studio-proposals.md)). A collection has a name, a
purpose, and columns. Each column has a type (text, number, boolean,
date and time, or a list of strings) and a description. The agent
reads the purpose and the descriptions to know what goes where.

Every run's system prompt lists the collections its State catalog
holds, with their columns ([System prompt](system-prompt.md)). The
agent does not need to look them up. The catalog holds every
collection the agent can read, each with the agent's mode on it.

### Records

A record is one row. Its values must match the columns exactly:
a number column takes a number, not the text `"42"`. A record that
breaks a rule is refused, and the error lists every problem at once.

Each record gets a number, its id, from 1 upwards. An id is never
reused, even after the record is removed.

A collection can mark one column as unique, such as an email or a
URL. Adding a record whose unique value already exists updates the
existing record instead of creating a duplicate.

### Finding records

- `record_search` finds records by the words in their values, in one
  collection or in every collection the agent can read.
- `record_list` lists one collection, filtered by column values,
  changes since a time, and sorted.

A queue or hand-off collection keeps its state in a text column with
a fixed list of allowed values, written on every record. Consumers
find work by filtering on that column. A check for an existing record
filters on the unique column, or runs one `record_search` with `OR`.

### Organisation and guild collections

- A **guild's own collection** belongs to one guild. It is listed
  under that guild and starts with that guild at `write`. Deleting
  the guild deletes the collection and its records.
- An **organisation collection** belongs to no guild. It starts with
  the organisation at `read`, so every agent reads it and none writes
  it.

The owner is placement only. Moving a collection between a guild and
the organisation leaves its access list as it is.

A name is unique in the whole organisation, whatever the owner. Two
guilds cannot both own a collection called `queue`.

### Who reaches a collection

A collection's access list gives the organisation, a guild, or one
agent a mode on it. An agent's mode is its own row when it has one,
otherwise the better of its guild's row and the organisation's row.
No row is no access. The rule is the same for notes
([Access](access.md#access-lists-for-notes-collections-and-files)).

So one agent can be held back or raised:

- `none` keeps it out of a collection the rest of its guild reaches
- `read` holds it to reading where its guild writes
- `write` raises it above a guild that only reads

A guild row shares a collection with a second guild. The
organisation row at `read` or `write` opens it to every agent.

A collection the agent cannot read behaves as if it did not exist. A
write to a collection the agent can only read is refused and names
the collection.

Every organisation member reaches every collection with `write`
through the **Tables** page and the HTTP API, except the own
collections of private guilds the member does not operate
([Guilds](guilds.md#visibility)).

## In the app

### The Tables page

The **Tables** page, at `/tables`, is where the organisation
builds its collections and browses their records.

The left column lists them by owner: the organisation's first, then
each guild's own under its name, guilds in name order. Each row shows
the name, purpose, live record count, and when it last changed.

While a table's **Access** tab is open, the left column lists the
tables by who their access lists reach instead, each table under every
group it matches, in name order within a group:

- **Organisation**, for an organisation row of read or write.
- **Guild · `<name>`**, one group per guild a read or write row names,
  keyed by the guild's id and in name order.
- **Individual agents**, for an agent row of read or write.
- **Access not fully known**, for a list that is empty or holds only
  agent **None** rows. The list leaves out the rows of private guilds
  the operator does not operate, so it cannot show that no one reaches
  the table; those rows are neither named nor counted.
- **Reading access** while a table's list is being read, and
  **Couldn't read access**, with **Retry**, when the read failed.

Opening a table from this list keeps the **Access** tab, and so does
going back to the list on a narrow screen. A saved access change
regroups the list at once.

**New table** asks for a name, a purpose, an owner (**Belongs to**:
the organisation, or one guild), and at least one column. A hint says
how the table starts: an organisation table with every agent reading
it, a guild table with that guild's agents reading and writing it.
Both are changed on the **Access** tab.

**Form** and **JSON** at the top of the dialog choose how the table is
written. **JSON** holds the name, the purpose, and the columns as one
text ([the format](#a-table-as-json)); **Belongs to** stays a select.
The two views edit the same table, so a switch keeps what was written.
While the text is not a table, the reason shows under it and **Form**
is off. **Create table** on a text that cannot be created lists every
problem: the name's, the purpose's, and each column's by position and
name.

A collection opens at `/tables/<id>` on **Records**.
`?tab=columns` and `?tab=access` open the other two views:

- **Records**: a grid over `id`, the declared columns, and
  `updated_at`.
  - Sort by clicking a header; an `array` column does not sort.
    Pages hold 50 records, with **Previous**, **Next**, and the total.
  - The search box runs the text search on Enter. It shows the top 50
    hits in rank order, with sorting and paging off. Emptying the box
    goes back to the listing.
  - **Filters** filter by column type, and apply to a search too:
    - an exact `id`
    - a select for a boolean or a column with allowed values: any,
      one value, or **(empty)**, which matches a missing value
    - from and to bounds for numbers and dates; equal bounds match
      one value
    - "contains" for any other text or list column
  - **Add record**, or clicking a row, opens the record dialog
    ([below](#the-record-dialog)).
  - The pencil in a column's cell, shown on hover or focus, edits that
    one value in place. It opens the dialog's field for the column,
    with **Cancel** and **Save changes**, and checks and sends the value
    as the dialog does. `id` and `updated_at` have no pencil.
  - **Select records** turns on selection mode, and **Exit selection
    mode** turns it off and clears the column and the selection. In
    the mode a row opens nothing and its cells have no pencil.
    **Column to edit** takes one of the table's columns first; `id`
    and `updated_at` are not among them, and a table without columns
    has none to take. The boxes stay off until a column is chosen,
    and choosing another clears the selection. The box on a row then
    selects the record, and **Select this page** in the header selects
    every record of the page, or none. Each change of the table, the
    search, the filters, the sort or the page clears the selection,
    even when the same records stay shown, and the boxes stay off
    until the new view's records arrive; a column the table loses
    clears it too. Fetching the same view again keeps it, less the
    records the view no longer shows. A bar shows how many are
    selected, **Clear selection**, and **Edit selected**.
  - **Edit selected** sets the chosen column to the same value on
    every selected record, and names the column and the records' ids;
    the column does not change in the dialog. It takes the dialog's
    field for the column, checked as the dialog checks it; an empty
    field clears the value. A unique column takes a value on one
    record only; for several it can only be cleared. A column the
    table loses while the dialog is open is named, and nothing saves.
    Each record is saved by its own `PATCH`, one at a time, so it
    keeps its other values and the server applies every rule of a
    record write to it alone. The first save fixes the value: the
    field stays off while the records save and after. After a save the
    server refuses for some records, the dialog names every record
    saved so far and lists the refused ones with its reasons, and **Retry
    failed** sends them the same value, to them only. The dialog does
    not close while the records save.
  - The delete button on a row removes the record after a confirm.
    Its id is not reused.
  - **Delete all** empties the collection after a confirm that asks
    for its name. The collection, its columns, and its access stay,
    and ids are not reused. It is disabled on an empty collection.
  - **Refresh** re-reads the records.
  - A stored value that does not fit its column shows as a marked
    chip in the grid.
- **Columns**: one row per column: name, type (text, number,
  boolean, datetime, array), **required**, **unique** (text and
  number only), description in a multi-line box with a character
  count, and for a text or array column its allowed values.
  - Rows move up and down. Columns are added and removed. Rule breaks
    show inline.
  - **Save columns** on a collection with live records first asks to
    apply the listed changes to its records: a rename moves the value
    in every record, a removal deletes the values, a retype or a
    changed value list leaves values as they are.
  - Adding a column or changing a description applies directly.
  - While **Save columns** is off, the reason shows below it: no
    column changes to save, the columns being saved, or each rule
    break with its column's position and name, or the table's for
    too many columns.
  - **Discard** drops the unsaved changes.
  - A column that cannot become unique because values repeat is
    refused by the server, with the duplicates listed.
  - **Form** and **JSON** choose how the columns are edited. **JSON**
    holds them as one text ([the format](#a-table-as-json)), a list of
    columns or a whole table, whose columns are taken. Both views edit
    the same unsaved changes, checked, confirmed, and saved the same
    way. While the text is not a list of columns, the reason shows
    under it and below **Save columns**, and **Form** is off.
    **Discard** puts the saved columns back in the text.
  - In the JSON text a column keeps its values while it keeps its
    name. A column under a new name is removed and added again, which
    deletes its values, unless it carries `rename_from` with its
    current name.
- **Access**: the **Access** panel of the collection, with the
  number of rows as the tab's count. It lists the organisation, the
  guilds, and the agents on its access list, each with its mode, and
  adds, changes, and removes rows
  ([Access](access.md#the-access-panel)).

The header shows the name, the owner chip, the record and column
counts, and the purpose. It also has:

- a pencil to rename the collection, edit its purpose, or move it
  between the organisation and a guild. When the owner changes, a
  banner says that only the placement changes and the access list
  stays.
- **Copy table as JSON**, which copies the name, the purpose, and the
  columns in [the format](#a-table-as-json) the JSON views take.
- **Export**, which downloads the records as JSONL.
- **Delete**, which confirms with the record count and the name typed
  out, and removes its access list with it.

Records re-read after every write and when the window regains focus.

The Prompt Studio inspector shows the same records under
**State** › **Tables** ([Prompt Studio](prompt-studio.md)). The coach can
propose to create, change, or delete the source guild's own
collections, to create organisation collections, and to add columns to
an existing organisation collection. A proposal can also change the
access rows of the source guild and its live members
([Studio proposals](studio-proposals.md)). Another guild's own
collections are out of the coach's reach.

### The record dialog

The record dialog holds one field per column, with the column's
description under it and `*` on a required column:

| Column | Field |
|---|---|
| `text` | a text box as tall as its text |
| `text` with allowed values, `boolean` | a select, with **(not set)** |
| `number` | a number input |
| `datetime` | a local date and time, saved in UTC |
| `array` | comma-separated items; blank items are dropped |

An empty field means no value. The dialog checks each field before it
sends: a number, `true` or `false`, a date and time, only allowed
values in a list it changes, and every required column set. A saved record also shows its version, who
changed it last, and the provenance strip
([Artifact store](artifacts.md#every-change-is-recorded)). A field
whose stored value no longer fits its column is flagged.

A record opened from a row shows its place in the view, such as
`12 of 340`, with **Previous record** and **Next record** beside it.
They follow the view's search, filters, and sort. A step past the
page's last record turns to the next page and opens its first record,
and a step before its first opens the last record of the page before.
A record with an unsaved change shows **Unsaved changes** and steps
nowhere until the change is saved or put back.

- **Save changes** sends only the fields that changed.
- When the server rejects the record, the dialog shows its answer
  verbatim, including a multi-line `record rejected` list.
- After a save, a notice says when the record merged into an existing
  one (`Merged into record #N`) and which values still do not fit
  their columns.
- **Delete record** removes the record at once.

### A table as JSON

The JSON views of **New table** and of **Columns**, and **Copy table
as JSON**, share one format:

```json
{
  "name": "leads",
  "purpose": "People to contact, one per email address",
  "columns": [
    {
      "name": "email",
      "type": "text",
      "description": "The lead's email address",
      "required": true,
      "unique": true
    },
    {
      "name": "status",
      "type": "text",
      "description": "Where the lead stands",
      "required": false,
      "unique": false,
      "values": ["new", "contacted", "won"]
    }
  ]
}
```

- A column needs `type`. `required` and `unique` left out are false,
  and `values` left out allows any value. The
  [column rules](#columns) apply as in the form.
- A list of columns alone is accepted in place of the object.
- The fields the API returns with a table (`id`, `display_path`,
  `scope`, `guild`, `access`, `created_at`, `updated_at`, `count`) are
  ignored, so a table read from the API pastes as it is. Any other
  field is refused and named.
- The owner and the access list are not part of the text.
- `rename_from` on a column names the saved column it renames. It is
  refused when no saved column has that name.

### What a guild or an agent reaches

The **Tables** sub-tab of the guild's and the agent's **State** lists
the tables that guild's agents, or that agent, reach. Each is one
link to the table, showing its placement, its purpose, its record
count, and its mode. **New table** opens the **Tables** page's dialog, with
the guild as the owner at first. With no table reached, the sub-tab
says **No tables yet**.

The **Access** sub-tab of the guild's and the agent's **State**
lists the tables that guild's agents, or that agent, reach, each with
its mode, next to the notes. Both sections show, with **None.** when
one is empty. The listing is read only. A table there opens its
**Access** tab on the **Tables** page
([Access](access.md#what-a-guild-or-an-agent-reaches)).

### Embedding in the Prompt

The Prompt tab's **Insert › Table** adds a collection to the Prompt as
`![[display-path]]`. In the run's prompt it becomes the collection's
name; records are not inlined ([Prompt](prompt.md)).

**Insert › Column** picks a table, then one of its columns, and adds
it as `` `table.column` ``. The picker shows each column's type and
description, so the Prompt names the column exactly
([Prompt](prompt.md#columns)).

## Rules and limits

| Rule | Value or behaviour |
|---|---|
| Name | lowercase letter first, then lowercase letters, digits, `_`, `-`; 63 characters at most; unique in the organisation among live collections |
| Purpose | required, 400 characters at most |
| Collections per organisation | 100 live |
| Records per collection | 10 000 live |
| Columns per collection | 64 |
| Unique columns | at most one, text or number |
| Indexed text per record | 32 KB; text past it is not searched |
| Ids | start at 1, never reused |
| Who creates, changes, deletes a collection | the operator only |
| Starting access | owned by a guild: the guild at `write`; owned by the organisation: the organisation at `read` |
| Who changes the access list | the operator only |
| Size of one record | 256 KB of JSON |
| Column values | text, number, boolean, datetime, or a list of strings; a many-to-many of records is a second collection |
| Agent queries | the record tools only; a script reads records only from a tool result |
| Collections listed in State | 50 at most |
| Unknown or unreadable collection | 404, as if it did not exist |
| Write with `read` access | 403, naming the collection |

## Reference

### Storage

A collection is an `artifact_collections` row: `name`, `purpose`,
`columns`, `next_id`, and `guild_id`.

- `guild_id` set: the collection belongs to that guild
  (`scope: "guild"`).
- `guild_id` null: an organisation collection (`scope: "org"`).

Records are artifacts of `kind` `object` that belong to the organisation. `key` is
the decimal id. `content_json` holds the declared columns only.
`identity` holds the normalised unique value. There is no guild or
agent form of a record, and no folder inside a collection.

Name rule: `^[a-z][a-z0-9_-]{0,62}$`.

Code: `apps/orchestrator/src/artifacts/collections.ts`,
`apps/orchestrator/src/artifacts/records.ts`,
`apps/orchestrator/src/artifacts/guild-tables.ts`,
`apps/orchestrator/src/db/collections.ts`.

### Columns

`apps/orchestrator/src/artifacts/columns.ts` is the column dialect.
Each column is `{ name, type, description, required, unique,
values }`:

| Field | Rule |
|---|---|
| `name` | `^[a-z][a-z0-9_]{0,63}$`, unique in the collection; `id`, `created_at`, `updated_at`, `created_by`, and `updated_by` are reserved |
| `type` | `text`, `number`, `boolean`, `datetime`, or `array` |
| `description` | required, at most 1,000 characters; State prints it to the agents |
| `required` | default false |
| `unique` | default false; `text` or `number` only; at most one per collection |
| `values` | `text` or `array` only: 1 to 50 distinct non-empty strings of at most 64 characters; the column then accepts only those |

A value is accepted by its column's type only:

- a string for `text` (one of `values` when the column lists them)
- a finite JSON number for `number`
- `true` or `false` for `boolean`
- an ISO 8601 string with a timezone for `datetime` (stored
  normalised to UTC)
- a JSON list of distinct non-empty strings for `array` (at most 50
  items, each at most 2,000 characters; one of `values` when the
  column lists them)

`[]` is a value, not a missing column. There is no coercion (`"42"`
in a number column is an error). There is no nested object type.

Changing the columns of a live collection is applied to the records
in the same transaction:

- a renamed column (`rename_from` on the new definition) moves its
  key in every live record
- a removed column drops it
- a column that becomes unique is refused with 409 while live
  records repeat a value
- the search text is rebuilt

Retyping a column or changing its `values` leaves stored values as
they are. They surface as `warnings` on the next `record_update` of
that record.

### Writes and ids

`record_add` validates the whole body. An unknown column, a missing
required column, a wrong type, a value outside `values`, or an
unparsable datetime is a problem. Every problem is reported in one
422 with nothing written:

```text
record rejected
- column "status": expected one of new, contacted, won, lost; got "pending"
- column "score": expected number; got "42"
- column "notes": unknown column; declared columns are email, status, score, signed_up_at
```

The store then locks the collection row, takes `next_id` as the
record's id, writes the record with `key` equal to its decimal form,
and increments the counter in the same transaction.

`record_update` merges a patch. The columns present are validated by
the same rules. `null` clears an optional column and is a problem on
a required one. The rest of the record is kept. After the merge the
store checks the whole record against the current columns. It returns
problems in columns the patch did not touch as `warnings` without
rejecting the write.

`record_remove` soft-deletes one record.

All three need `write`. An unknown id is 404.

The operator can drop every live record at once without deleting the
collection. Ids are still never reused.

### Unique column

The store derives `identity` from the unique column on every write.
Text is NFC-normalised, trimmed, and lowercased. A number is its
decimal string.

A `record_add` whose identity already exists among the live records
becomes an update of that record, with the sent body as the patch.
The tool result carries `note: merged into existing record <id>`; the
HTTP API returns `merged: <id>`.

A `record_update` that moves the unique column onto another record's
value fails with 409 naming that record.

A partial unique index on (`collection_id`, `identity`) over live
records backs the rule. The comparison is exact, never by similarity.

### Records as returned

Every record a tool or the API returns carries `id`, `collection`,
the declared columns, `created_at`, `updated_at`, `updated_by`, and
`version`. The API adds `display_path`. The body holds declared
columns only.

### Record tools

Five tools, each naming the collection by `collection`:

```text
record_search  { collection?, query, where?, limit? }
record_list    { collection, where?, since?, order?, limit?, offset? }
record_add     { collection, body }
record_update  { collection, id, body }
record_remove  { collection, id }
```

- `record_add` takes `body` (declared columns only). It validates
  every value and rejects with every problem at once (422
  `record rejected`). It assigns the id and returns `{ record }`, plus
  `note: merged into existing record <id>` when the unique column
  matched a live record.
- `record_update` takes `id` and a `body` of the columns that change
  (`null` clears an optional column). It returns
  `{ record, warnings? }`.
- `record_remove` soft-deletes by `id` and returns `{ removed }`.
- A successful `record_add` publishes `guild.artifacts.changed` for the
  collection path. `record_update` and `record_remove` publish it for
  the record path.

### Search

`record_search` is lexical: PostgreSQL text search (`tsvector`,
`simple` configuration), with `pg_trgm` similarity on one text or open
array column at a time. There are no embeddings.

Each record is indexed on its id and `search_blob`: every value in
the body as text, keys left out so that a column name shared by every
record never matches. `identity` is not indexed. The blob is cut at
32 KB.

`query` uses the `websearch_to_tsquery` grammar:

- terms are ANDed
- `OR` widens
- quotes keep a phrase
- `-` excludes

A query that is one token also matches the value text by substring,
so a partial identifier hits. Search is not fuzzy: a misspelled word
finds nothing.

Without `collection`, it runs over every collection the agent can
read, and each hit carries `collection`. With `collection`, `where`
narrows the hits by column. `where` without `collection` is 422
`where needs a collection`.

Results are ranked by `ts_rank_cd` plus the similarity of every text
or open-array `where` term, then by `updated_at`. `limit` is 20 by
default and at most 100.

The **Tables** page's record search runs the same predicate.

### `record_list`

`record_list` lists one collection:

- `where`: `{ column: term }`, at most 8 columns, a term at most 200
  characters; `id` is allowed.
- `since`: an ISO 8601 timestamp; only records created or updated at
  or after it.
- `order`: `{ column, direction }` (or the string `"column desc"`)
  over a declared column (not an `array`), `id`, `created_at`, or
  `updated_at`. Default `id asc`. With `since`, default
  `updated_at asc`. A schedule wake-up carries `previous_run_at`, so
  a routine can pick up exactly what changed since it last fired.
- `limit` 20 by default and at most 100; `offset` 0 or more.

A `where` term matches by the column's type:

| Column | Term matches by |
|---|---|
| `text` | substring, plus similar spelling (`word_similarity` ≥ 0.5) when the term has no digit |
| `text` with `values` | exact; a term outside the list is a 422 naming the allowed values |
| `number`, `datetime` | exact, or `{ "gte": v }`, `{ "lte": v }`, or both |
| `boolean`, `id` | exact |
| `array` | an item by substring, plus similar spelling when the term has no digit |
| `array` with `values` | contains that text item exactly; a term outside the list is a 422 |
| any | `null` matches a missing or null value |

The result is `{ total, records }`. `total` counts every record
matching `where` and `since`, regardless of paging. `where` with `id`
reads one record.

Similar spelling applies to one text or open array column at a time,
never to a whole record or to a term with a digit. At the 0.5 floor a
transposition in a five-letter word still matches.

A narrowed `record_list` (`where` or `since`) that matches nothing
returns a `hint` that explains:

- what was asked
- how many records the collection holds and when the newest changed
- the declared columns with their types and flags
- that a larger limit will not change the answer

With `since`, it adds that existence checks use `where` on the
unique column or `record_search`. Otherwise it restates how `where`
matches by type and that `record_search` matches words in the
values.

### Access list

A collection's access list is its `artifact_access` rows with
`target_kind` `collection` and the collection id
([Access](access.md#access-lists)). Any subject may hold a row on any
collection, a guild's own included.

Creating a collection writes its starting row. Changing its owner
leaves its rows as they are. Deleting a collection soft-deletes its
records and drops its rows. Clearing its records leaves the
collection and its rows. Deleting a guild or an agent drops the rows
that name it.

A tool call on a collection the agent cannot read fails with 404
`unknown collection <name>`. A write with `read` fails with 403
`no write access to <name>`.

### In State

State lists, in name order and capped at 50, every collection the
agent can read, at its mode. Each entry has `name`, `purpose`,
`access` (`read` or `write`), `scope` (`guild` for a table placed in
a guild, `org` for an organisation table), `display_path`, and
`columns`. Past the cap, one more entry carries
`truncated: true`. The record tools reach the same collections at the
same modes.

### HTTP

Organisation-authorized routes behind the **Tables** page, all
acting as the operator:

```text
GET    /api/collections                                    every live collection with its record count
POST   /api/collections                                    { name, purpose, columns?, guild_id? }; 201
GET    /api/collections/:collection_id                     the collection and its count
PATCH  /api/collections/:collection_id                     { name?, purpose?, columns?, guild_id? }; a renamed column carries rename_from; guild_id null moves it to the organisation
DELETE /api/collections/:collection_id                     204
GET    /api/collections/:collection_id/export              the live records as JSONL, without collection and version
GET    /api/collections/:collection_id/records             query, where, since, order, limit, offset; { total, records, columns }
POST   /api/collections/:collection_id/records             { body }; 201 { record, merged }
DELETE /api/collections/:collection_id/records             every live record; the collection, its access list, and next_id stay; 204
GET    /api/collections/:collection_id/records/:record_id
PATCH  /api/collections/:collection_id/records/:record_id  { body }; { record, warnings }
DELETE /api/collections/:collection_id/records/:record_id  204
GET    /api/collections/:collection_id/access              { subjects }: the access list
PUT    /api/collections/:collection_id/access              { subjects: [{ type, id, mode }] }: the full list, replacing it
```

- `where` and `order` travel as JSON in the query string. `order_by`
  and `direction` are accepted in place of `order`.
- A `query` runs the text search instead of a listing; `total` is
  then the number of hits.
- `name` and `purpose` are strings, `guild_id` a string or null,
  `columns` a list of objects whose `name`, `type`, `description` and
  `rename_from` are strings, `required` and `unique` true or false, and
  `values` a list of strings, a record's `body` an object whose values
  are text, numbers, true or false, lists of text, or null, and each
  query value given once. Anything else is 422 naming the field.
- Records carry `display_path`, so the provenance strip can look them
  up.
- The routes act as the operator for any organisation member. They
  list and change every collection of the organisation except the
  own collections of private guilds the member does not operate,
  which answer 404 `unknown collection`.
- The access routes, their refusals, and their change-log entries are
  in [Access](access.md#access-lists).
- **Delete all**, deleting a collection, and a column rename or
  removal record no file change
  ([Artifact store](artifacts.md#file-provenance)).

Code: `apps/orchestrator/src/http/collection-routes.ts`,
`apps/orchestrator/src/artifacts/collection-views.ts`,
`apps/orchestrator/src/artifacts/search.ts`,
`apps/orchestrator/src/toolbox/artifacts.ts`.
