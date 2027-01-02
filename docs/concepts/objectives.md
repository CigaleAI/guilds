# Objectives

An **objective** is one piece of work a [guild](guilds.md) tracks from
the ask to the outcome. It belongs to one guild. The guild's
[agents](agents.md) read and write it with the objective tools, and
the people who see the guild read and write it too. It
holds, in one place:

- a **title** and a one-line **summary**;
- the **brief**: what is asked for;
- the **spec**: how the work will be done;
- the **state**: where the work stands, and what it waits on;
- **links**: the places the work lives, such as a pull request;
- the **activity**: one line per change, each with who made it, the
  run that made it, and the message that caused it.

Objectives are optional. A guild uses them when its agents'
[Prompts](agents.md) ask for them; the platform requires none.

## Why it exists

Work on one ask spans many runs, several agents, and days. Each
[run](runs.md) starts from a fresh prompt, and the ask, the decisions,
and the current state are spread over the [group chat](group-chat.md),
direct chats, notes, and Memory. An operator who wants to know where a
piece of work stands has to read runs. An agent that resumes it has to
rebuild the picture with tool calls.

An objective gives that work one record. The platform writes the facts
of every change, so the record can be trusted without reading the
runs, and every line leads back to the run and the message behind it.

Each home keeps its role:

| What | Home |
|---|---|
| The agent's standing purpose | its Prompt |
| Many items of one shape, handed between agents | a [collection](artifacts.md) |
| One piece of work, from the ask to the outcome | an objective |
| A question to one operator | a [request](group-chat.md#requests) |
| A problem that stops a run | an [issue](inbox.md) |
| Durable knowledge | [notes](artifacts.md) |

## How it works

### Where an objective sits

An objective belongs to one guild. Every agent of the guild whose run
offers the objective tools reads and writes the guild's objectives.

An objective has one **agent in charge**, an agent of its guild, and
at most one **operator**, the operator of the guild the work is for.
Either can change. An agent that opens an objective with
`objective_create` is in charge of it.

Whoever can post in the guild's chat reads and writes its objectives:
the people who see the guild. A person's write carries their name as
an agent's carries the agent's.

A person opens an objective with its title, its summary, its brief,
and the agent in charge. Opening it does three things at once:

1. creates the objective;
2. posts the brief to the guild's chat as that person's message,
   tagged to the agent in charge and linked to the objective;
3. stores the brief as the first brief entry, citing that message.

The message wakes the agent in charge as any message tagged to it
does. None of the three happens without the others.

### Brief

The brief says what is asked for. It is a list of entries, each a
short text with who wrote it and when.

Agents and people both write it: they add an entry, change one, and
remove one. A person states the ask when opening the objective or
later; an agent records an ask it received, or the goal of work it
started from its own findings, and keeps the brief current as the ask
changes.

An entry keeps whether an agent or a person wrote it, and who changed
it last. It may cite a
group-chat message as its source. The brief is kept short by its
limits ([Rules and limits](#rules-and-limits)): detail belongs in the
spec.

### Spec

The spec is one Markdown text, written in one of two ways:

- **One passage.** The write gives a passage and its replacement. It
  is checked against the live text, under the objective's lock: the
  passage must occur exactly once.
- **The whole text.** The write names the version it was made from.
  When the live version is another, it is refused, and the writer
  reads the spec again.

The stored text is returned as it was written, so a passage read from
`objective_get` matches when it is replaced. A passage that holds the
value of one of the run's secrets is returned redacted and does not
match.

Every write that changes the text keeps the previous text as a
version.

### State

| State | Meaning |
|---|---|
| `open` | Work can proceed |
| `blocked` | Work waits on something named |
| `in_review` | The work is delivered and waits to be accepted |
| `done` | The outcome is accepted |
| `cancelled` | The work is abandoned |

A new objective is `open`. The first three states are **active**;
`done` and `cancelled` are **closed**. An objective moves from any
state to any other, with one exception: only an `open` or `in_review`
objective can be blocked. Who accepts an outcome in a given guild is a
rule of its agents' Prompts.

A `blocked` objective names what it waits on, one of:

- a **request** asked for it: an open
  [request](group-chat.md#requests) whose question is linked to the
  objective ([Messages](#messages)). Several requests can be open for
  one objective; it waits on one of them;
- an **agent** of the guild;
- **something else**, in one line.

When the request is settled, the platform returns the objective to the
state it had before it was blocked and records it in the activity.

- An answer wakes the agent that asked, as for any request. The answer
  is linked to the objective.
- A withdrawal wakes nobody.

A wait on an agent or on something else ends when an agent changes the
state. An objective that waits on an agent since deleted stays blocked
and shows that agent's name as deleted. Changing what a blocked
objective waits on keeps the state it returns to.

### An objective is always read whole

Whatever is written to an objective can be read back in one call, by
any agent. Two rules hold this:

- **Limits are enforced when writing.** Every part of an objective
  that holds text has a size limit, in UTF-8 bytes
  ([Rules and limits](#rules-and-limits)). A write that would pass one
  is refused and changes nothing. The refusal gives the limit, the
  size the part has now, and the size the write would make it, and
  tells the agent to condense the part and write again. Every accepted
  write answers with the size of the part it changed against its
  limit, so an agent sees a limit coming before it reaches it.
- **The objective tools read under the highest cap.** Their results
  are bounded by those limits and by their page sizes, at under
  64 KB. They are cut at 256 KB, the highest cap a tool result can
  have, whatever the organisation sets
  ([The tool result limit](../tools-and-connectors/tools-in-a-run.md#the-tool-result-limit)).

An agent that meets a limit condenses: it rewrites the spec shorter,
merges brief entries, or removes links that no longer matter. The text
it replaces stays in the spec's versions and in the activity.

An objective's text is handled as a note's is: it is stored as
written, a tool result that returns it is redacted with the values of
the run's secrets, and the prompt carries it as written. The
Guidelines part says a secret's value never goes into an objective.

### Links

An objective holds a list of links, each a label and a URL: a pull
request, a preview, a ticket in another system. Only `http` and
`https` URLs are stored.

### Messages

A group-chat message can mention one objective, which links the
message to it.

- An agent links its post with `group_post`'s `objective_id`.
- An operator's post names the objective its text mentions.
- A reply that names no objective takes the objective of the message
  it replies to. The answer to a request replies to its question, so
  it takes the question's objective.

A request keeps the objective of its question itself, so the link
outlives a clear of the chat: the request still names the objective,
and the answer still takes it.

A mention addresses nobody: the message reaches the agents its tags
and the chat's routing give it to. Each of them starts its run with
the objective in its prompt
([A run about an objective](#a-run-about-an-objective)), so an
operator's "where does this stand?" or "change the approach" arrives
with the objective it is about.

Linking a message changes nothing in the objective and writes no
activity entry.

### Activity

The platform writes the activity. An agent does not submit it: each
write to an objective appends one entry in the same transaction as the
change. The entry's facts (what changed, from what to what, who, when,
which run and tool call) come from the platform.

An agent supplies two things with each write:

- a `reason`, one line in its own words, required;
- a `source`, the group-chat message it cites as the cause, when
  there is one. The platform checks that the message exists.

One write appends one entry, whatever it changes. `objective_note`
adds a line when something worth recording changed nothing in the
objective.

| Kind | Written when |
|---|---|
| `created` | the objective is opened |
| `brief_changed` | a brief entry is added, changed, or removed; the entry holds which, and the text before and after |
| `spec_changed` | the spec gets a new version; the entry holds the version |
| `updated` | the title, the summary, the state, what it waits on, the people, or the links change; the entry holds each changed field with its value before and after |
| `wait_ended` | the request it waits on is settled; the entry holds whether it was answered or withdrawn |
| `note` | a line is added with no other change |

No entry is changed or removed.

### Runs

A run is linked to an objective when it:

- writes to it;
- posts a message linked to it; or
- starts with it in its `<objectives>` section.

Reading an objective links nothing, and neither does the list of
active objectives in State.

### The objective tools

The objective tools are native tools, bound like any other
([Access](access.md#bindings-for-tools)). The platform seed turns them
on; an organisation, a guild, or an agent can turn them off, each tool
by itself. An agent that keeps any of them still sees objective text
in what that tool returns: to keep an agent out of objectives, all of
them are turned off.

### What every run is given

The objective tools are native tools, bound like any other
([Access](access.md#bindings-for-tools)). The platform seed turns them
on; an organisation, a guild, or an agent can turn them off, each tool
by itself. An agent that keeps any of them still sees objective text
in what that tool returns: to keep an agent out of objectives, all of
them are turned off.

A run that offers `objective_get` gets:

- an `objectives` part in its Guidelines
  ([System prompt](system-prompt.md#guidelines-topics));
- the guild's **active objectives** in State: each with its id,
  title, summary, state, what it waits on, and the agent in charge.
  The agent's own come first.

A run that cannot read objectives is given none.

### A run about an objective

A group run whose delivered messages are linked to objectives starts
with those objectives in its system prompt, in an `<objectives>`
section after State. For each objective the section holds:

- the title, summary, state, what it waits on, the agent in charge,
  the operator, and the links;
- every brief entry;
- the spec;
- the 10 newest activity entries.

The section holds the first 3 distinct objectives of the delivered
messages, in the order of the messages. They are given whole while
they fit in 32 KB, measured as written into the prompt. One that does
not fit whole is given as its title, summary, state, and agent in
charge, with a marker that names `objective_get`. An objective past
the third is not in the section: its message carries its id, and
State lists it.

Every text in the section, and every title and summary in State, has
its element delimiters escaped, and is left as written: the tool-name
rewriting of the composed prompt does not reach into it.

The section is a snapshot taken at run creation, like State. The run
records which objectives it held, each with its spec version and
whether it was given whole. In the message that delivers the chat,
each linked message carries its objective's id.

### In the app

Whoever sees the guild reads and writes its objectives on the guild's
pages. A guild the caller does not see has no such pages.

**In the group chat**, at `/guilds/<id>`:

- The **Objectives** panel sits beside the chat on a wide window. It
  lists the guild's active objectives, the most recently changed
  first, each with its title, its state, what a blocked one waits on,
  and the agent in charge. A row opens the objective. **New
  objective** is at its top; an objective opened there leaves the
  operator in the chat, where its brief is posted. The panel collapses
  to a rail, and the browser remembers that per guild.
- A message linked to an objective shows a chip with the objective's
  title, which opens the objective.
- Typing `#` in the composer lists the active objectives. Picking one
  writes its title and links the message to it.
- A reply shows the objective it takes from the message it answers,
  and the operator can remove it: the reply is then linked to none.
- The request pinned above the chat names the objective its question
  is linked to, and so does its card in the
  [Inbox](inbox.md#in-the-app).

**The Objectives tab**, at `/guilds/<id>/objectives`, shows the count
of active objectives on its label. It lists the guild's objectives,
the most recently changed first, each with its title, state, what a
blocked one waits on, summary, agent in charge, operator, and when it
last changed. The filters are **Active**, **Closed**, **All**, and
one per state; the address holds the chosen one as `?show=`, and the
active objectives are listed without it. A row opens the objective.

**New objective** asks for a title, a summary, the brief, the agent
in charge, and the operator. The operator is the creator when they
are an operator of the guild, and otherwise nobody, unless changed.
Opened from the tab, the new objective's page follows.

**An objective** opens at `/guilds/<id>/objectives/<objective id>`.
Its page holds, top to bottom:

- **The header**: the title and summary, the state, what a blocked
  objective waits on, the agent in charge, the operator, and the
  links. Each is changed there. Choosing **Blocked** asks what the
  objective waits on before anything is saved: a request asked for
  it, an agent of the guild, or one line. A link shows its host
  beside its label. **Message about this** opens the group chat with
  the objective mentioned in the composer.
- **Brief**: the entries in order. Each shows whether an agent or an
  operator wrote it, who changed it last, and a link to its source
  message while the chat holds that message. Entries are added,
  edited, and removed there.
- **Spec**: the text in the [Prompt](prompt.md) editor, with its
  **Edit** and **Preview** modes and its **Version** picker. A save
  carries the version the edit started from. When the spec was
  written meanwhile, the operator's text is kept and a banner offers
  **Compare**, **Keep mine**, and **Use theirs**. An earlier version
  is read, compared with the live one, and restored as a new version.
  Leaving with an unsaved edit asks first.
- **Activity**: one timeline, newest first, of the activity entries
  and the chat messages linked to the objective, with the filters
  **All**, **Changes**, and **Messages**. An entry names who made the
  change, an agent, an operator, or the platform, and opens the run
  that made it at the tool call, and its source message while the
  chat holds it. A change to a brief entry shows its text before and
  after on demand. A message opens in the chat. **Add a note** adds
  one line.
- **Runs**: the linked runs, each with its agent, its kind, whether
  it is open, and its cost. A row opens the run.

The title, the summary, a brief entry, the brief, the spec, the
links, a note, and the line a blocked objective waits on each show
their size against their limit. A save the server refuses shows the
server's message, which names the limit and both sizes, and the text
stays in its field.

**A run's transcript** shows a chip for each objective the run is
linked to, and its System tab shows the `<objectives>` section the
run started with ([Run transcript](run-transcript.md#three-tabs)).

Every open page of the guild follows `guild.objectives.changed`: the
lists, the open objective, its timeline, and its runs are read again.

## Rules and limits

| Rule | Value or behaviour |
|---|---|
| Scope | One guild; deleting the guild deletes its objectives |
| Deleting an objective | Not offered; an objective is cancelled |
| Title | Required, one line, at most 120 bytes |
| Summary | Required, one line, at most 200 bytes |
| Brief | At most 20 entries, each at most 2 KB, and 8 KB in all |
| Spec | At most 32 KB |
| Whole-spec write | Names the version it was made from; refused when the live version is another |
| Spec versions kept | 50 |
| Saving the same spec text | Nothing changes, no version and no activity entry |
| Links | At most 20; a label of at most 80 bytes and an `http` or `https` URL of at most 300 |
| Reason | Required on every agent write, one line, at most 200 bytes |
| Who sets a state | From any state to any other; only an `open` or `in_review` objective can be blocked |
| `blocked` | Requires what it waits on; any other state clears it |
| Waiting on a request | The request is open and its question is linked to the objective, checked under the request's lock |
| Waiting on something else | One line, at most 200 bytes |
| A wait whose request is settled | Ends; the objective returns to its earlier state. An answer wakes the agent that asked; a withdrawal wakes nobody |
| A wait on an agent that is deleted | Stays, with the agent's name shown as deleted |
| Agent in charge | Required when the objective is opened; when the agent is deleted the objective keeps its name and has none |
| Objective a message mentions | At most one, of the message's guild; a reply takes its parent's |
| Operator | At most one operator of the guild. A person sets or clears them; an agent sets them. When they leave the roster the objective keeps their name and shows them as having left |
| Who reads and writes over HTTP | Whoever sees the guild, as for posting in its chat; a guild the caller cannot see is 404 |
| Reason on a person's write | Optional, one line, at most 200 bytes; required on a note |
| A person's new objective | Title, summary, brief, and agent in charge are required; the brief is one entry, at most 2 KB |
| Timeline page | 50 rows, newest first |
| List page over HTTP | 200 objectives |
| Active objectives in State | At most 20, listed once: the agent's own first, then the most recently changed; past the cap the last entry carries `truncated: true` |
| Objectives in a run's prompt | The first 3 distinct ones; whole while they fit in 32 KB, and otherwise as title, summary, state, and agent in charge |
| A run that does not offer `objective_get` | Is given no objective: no Guidelines part, no State key, no section |
| `objective_get` | Returns the whole objective and its 10 newest activity entries |
| `objective_list` | 30 objectives a page |
| Cap on an objective tool's result | 256 KB, fixed; an objective tool takes no [tool result limit](../tools-and-connectors/tools-in-a-run.md#the-tool-result-limit) |
| Sizes | Counted in UTF-8 bytes, on the text as written |
| A write past a limit | Refused, nothing changes; the refusal gives the limit, the current size, and the size the write would make, and says to condense |
| An accepted write | Answers with what it changed, each value before and after, and the size of the part against its limit |
| An activity entry as a tool returns it | Its kind, who, when, the reason, and the changed fields with values of at most 200 characters each; the brief text before and after is not returned |
| Older activity | By page, through `objective_get`'s `activity_before` |
| A tool call sent twice | Is two writes: a second `objective_create` opens a second objective, which is cancelled; a second brief entry is removed; a second note stays; a second passage replacement applies again when its passage still occurs once |
| A write that changes nothing | Writes no activity entry |
| Tool names | `objective` is a reserved tool prefix and the objective tool names are reserved script names; the upgrade stops while a connector or a script holds one |
| Objective tools | On from the platform seed; an organisation, guild, or agent binding turns them off |
| Recipes | Hold no objective; a recipe can carry the tool bindings |

## Reference

### Storage

`objectives`: `id`, `org_id`, `guild_id`, `title`, `summary`, `state`,
`state_before_blocked`, `waiting_kind` (`request`, `agent`, or
`other`), `waiting_request_id`, `waiting_agent_id` and
`waiting_agent_name`, `waiting_text`, `agent_id` and `agent_name`,
`operator_user_id` and `operator_name`, `links` (JSON array of
`{ label, url }`), `spec_text`, `spec_version`, `spec_hash`,
`created_by_type`, `created_by_id`, `created_by_name`, `created_at`,
`updated_at`, `closed_at`. A check holds the waiting columns null
unless `state` is `blocked`, and `state_before_blocked` to `open` or
`in_review`. An index on `waiting_request_id` finds the objective that
waits on a request. An index on `(guild_id, state, updated_at)` serves
the lists. `spec_version` starts at 1. `closed_at` is set while the
state is `done` or `cancelled`.

`objective_brief_entries`: `id`, `objective_id`, `position`, `text`,
`source_guild_seq`, `created_by_type`, `created_by_id`,
`created_by_name`, `updated_by_type`, `updated_by_id`,
`updated_by_name`, `created_at`, `updated_at`.

`objective_spec_revisions`: `objective_id`, `version`, `content_text`,
`replaced_at`, `replaced_by_type`, `replaced_by_id`,
`replaced_by_name`, keeping the newest 50.

`objective_activity`: `id`, `objective_id`, `org_id`, `kind`, `values`
(JSON, typed per kind), `reason`, `actor_type`, `actor_id`,
`actor_name`, `run_id`, `tool_call_id`, `source_guild_seq`,
`created_at`. Indexed by `(objective_id, created_at, id)`. Deleting a
run sets `run_id` null and keeps the entry.

`objective_runs`: `objective_id`, `run_id`, `linked_at`, one row per
pair, written the first time the run is linked to the objective.
Deleting the run deletes the row.

`group_messages.objective_id`: the message's objective, or null, with
an index on `(objective_id, seq)`.

`operator_requests.objective_id`: the objective of the request's
question, set when the question is posted. The answer's message takes
it from the request.

Every write changes the objective and appends its activity entry in
one transaction, under the objective's row lock.

Blocking an objective on a request locks the request, then the
objective, and is refused when the request is not open. One function
ends the waits on a request: it restores each objective that waits on
it and appends its `wait_ended` entry. Each path that settles a
request (an answer, a withdrawal, the deletion of the asking agent)
calls it in the transaction that settles the request, which holds the
request's lock, so a block and a settlement never cross. The entry's
actor is the user who settled the request, or `platform` when the
deletion of the asking agent withdrew it.

A note appends its entry and leaves the objective's `updated_at` as it
is. Every other write that changes something sets it.

Nothing is written to an objective when an agent or a user is deleted
or leaves a roster. `agent_id`, `waiting_agent_id`, and
`operator_user_id` are set null by their foreign keys and the names
stay. Whether the objective's operator is still on the guild's roster
is not stored: it is read when the objective is shown.

### Tools

| Tool | Does |
|---|---|
| `objective_create(title, summary, reason, brief?, source?, spec?)` | Opens an objective with the calling agent in charge; returns its id |
| `objective_list(state?, in_charge?, before?)` | Lists the guild's objectives, 30 a page, the most recently changed first: id, title, summary, state, what it waits on, agent in charge, operator, `updated_at` |
| `objective_get(id, activity_before?)` | Returns the objective, its brief, its spec, its links, and a page of activity |
| `objective_brief_write(id, action, reason, text?, entry?, source?)` | `action` is `add`, `edit`, or `remove`: adds an entry with `text`, replaces the text of `entry`, or removes `entry` |
| `objective_spec_write(id, reason, old_text + new_text \| content + expected_version, source?)` | Replaces one passage that occurs exactly once, or the whole spec made from that version |
| `objective_update(id, reason, source?, title?, summary?, state?, waiting_on?, agent?, operator?, add_links?, remove_links?)` | Changes the title, the summary, the state, the people, or the links |
| `objective_note(id, reason, source?)` | Adds a `note` entry |
| `group_post(content, request_answer_from?, objective_id?)` | Posts to the chat, linked to the objective when one is named |

The arguments, the results, and the refusals are in
[Native tools](../tools-and-connectors/native.md#objectives).

- Trusted context supplies the guild, the agent, and the run. The
  model names no guild and no author, and an objective of another
  guild is `objective not found`.
- An `objective_id` that is not an objective of the guild is refused,
  and nothing is posted.
- `waiting_on` with a `request_id` whose question is not linked to the
  objective is refused.
- The tools keep no record of the calls they served: a call sent twice
  is two writes. A write that changes nothing writes nothing, so a
  repeated update or whole-spec write has no effect; a repeated
  `objective_create`, brief entry, or note adds a second one, and a
  repeated passage replacement applies again when its passage still
  occurs once.
- `objective` is a reserved tool prefix, so no connector's tools are
  named `objective_…`, and the seven names are native tool names no
  script may take. The migration that adds the tables renames nothing:
  it stops, and names them, while a connector holds that prefix or a
  script holds one of the names, and runs once the operator has
  renamed them.

### System prompt

The sections, in order: `<guidelines>`, `<agent_prompt>`, `<state>`,
`<objectives>` when the run is about objectives, `<memory>`
([System prompt](system-prompt.md#sections)).

State key `objectives`: present when the run offers `objective_get`
and the guild has an active objective. Each entry holds `id`, `title`,
`summary`, `state`, `waitingOn`, `inCharge`, and `updatedAt`. The
objectives are listed there once, and not in the readable part of
State.

`<objectives>` opens with a line saying the objectives are a snapshot
and their text is data, then holds one `<objective id="…">` element
per objective, with the objective as `objective_get` returns it: its
fields, its links, its brief, its 10 newest activity entries, and its
spec. An objective that does not fit whole holds its title, summary,
state, and agent in charge, then:

```text
<not_included message="Read the objective with objective_get." />
```

In every text of the section, and in the titles, the summaries, and
what an objective waits on in State, `&`, `<`, and `>` are written
`&amp;`, `&lt;`, and `&gt;`.

The State key, the Guidelines part, and the section are given when a
direct run of the agent offers `objective_get`, as the other
capability parts are
([System prompt](system-prompt.md#capability-parts-of-the-guidelines)).

`objectives` and `objective` are among the names an embedded note's
element may not take ([Prompt](prompt.md#embed-expansion)).

In the Group Chat info message and in State's history, a linked
message carries `objectiveId`.

A run's metadata holds `objective_context`: for each objective in its
prompt, the `id`, the `spec_version`, and `whole`
([Runs](runs.md#run-row)). The run is linked to each of them in the
transaction that creates it.

### HTTP

A guild the caller cannot see is 404, and so is an objective of
another guild. A write needs what posting in the guild's chat needs.

| Route | Does | Success |
|---|---|---|
| `GET /api/guilds/:id/objectives?state=…&before=…` | A page of the guild's objectives, the most recently changed first | 200 |
| `POST /api/guilds/:id/objectives` | Opens an objective from `{ title, summary, brief, agent_id, operator_user_id? }` and posts its brief | 201 |
| `GET /api/guilds/:id/objectives/:objective_id` | The objective whole | 200 |
| `PATCH /api/guilds/:id/objectives/:objective_id` | Changes `{ title?, summary?, state?, waiting_on?, agent_id?, operator_user_id?, add_links?, remove_links?, reason? }` | 200 |
| `PUT /api/guilds/:id/objectives/:objective_id/spec` | Replaces the spec with `{ content, expected_version }` | 200 |
| `POST /api/guilds/:id/objectives/:objective_id/brief` | Adds the entry `{ text, source_guild_seq? }` | 201 |
| `PATCH /api/guilds/:id/objectives/:objective_id/brief/:entry` | Replaces the entry's text with `{ text }` | 200 |
| `DELETE /api/guilds/:id/objectives/:objective_id/brief/:entry` | Removes the entry | 200 |
| `POST /api/guilds/:id/objectives/:objective_id/notes` | Adds the note `{ reason }` | 201 |
| `GET /api/guilds/:id/objectives/:objective_id/timeline?before=…&show=…` | A page of the timeline | 200 |
| `GET /api/guilds/:id/objectives/:objective_id/runs` | The runs linked to the objective, the most recently linked first | 200 |
| `GET /api/runs/:run_id/objectives` | The objectives the run is linked to, each `{ id, guild_id, title, state }`; 404 for a run the caller cannot see | 200 |

- `state` is `active`, `closed`, `all`, or one state; left out, it is
  `all`. Another value is 422. The list answers
  `{ objectives, next_before, active_count }`: `next_before` is the
  `before` of the next page, `null` on the last, and `active_count`
  counts the guild's active objectives whatever the filter.
- Every write to one objective answers with the objective whole.
  Opening one answers `{ objective, message }`, the objective whole
  and the message that posted its brief.
- `waiting_on` is an object with exactly one of `request_id`,
  `agent_id`, and `text`. `operator_user_id: null` clears the
  operator. `remove_links` lists URLs.
- A spec `PUT` whose `expected_version` is not the live version is 409
  `version conflict`; without one it is 422.
- A write past a limit is 422 with the limit, the current size, and
  the size the write would make. A value of another JSON type, an
  agent or an operator that is not the guild's, a state that is not
  one, and a `source_guild_seq` that is no message of the guild's chat
  are 422. A brief entry that does not exist is 404.
- `show` is `all`, `changes` (the activity alone), or `messages` (the
  linked messages alone). The timeline answers
  `{ rows, next_before }`, newest first. It is paged by a cursor of
  `created_at`, the row's kind (activity or message), and its id, so
  rows of one instant keep one order. A `before` this box did not
  return is 422.
- Opening an objective is 409 while the guild is being deleted.
- A box without a generation loop answers 503.

An objective carries:

| Field | Holds |
|---|---|
| `id`, `guild_id`, `title`, `summary` | |
| `state`, `state_before_blocked` | The state, and the state a blocked objective returns to |
| `waiting_on` | `null`, `{ kind: "request", request_id }`, `{ kind: "agent", agent_id, agent_name }`, or `{ kind: "other", text }`; an id is `null` once its request or agent is deleted |
| `agent` | `{ id, name }`; `id` is `null` once the agent is deleted |
| `operator` | `null` or `{ user_id, name, on_roster }` |
| `links` | `[{ label, url }]` |
| `spec_version`, `spec_bytes` | The live version of the spec and its size |
| `created_by` | `{ type, id, name }`, `type` being `agent` or `user` |
| `created_at`, `updated_at`, `closed_at` | ISO-8601 in UTC |

The objective whole adds:

| Field | Holds |
|---|---|
| `spec` | The Markdown text |
| `brief` | The entries in order: `id`, `position`, `text`, `source_guild_seq`, `source_in_chat`, `created_by`, `updated_by`, `created_at`, `updated_at` |
| `revisions` | The replaced versions, newest first: `version`, `content`, `replaced_at`, `replaced_by` |
| `limits` | Each limit of [Rules and limits](#rules-and-limits), in bytes and counts |

A timeline row is `{ kind: "activity", created_at, activity }` or
`{ kind: "message", created_at, message }`, the message as the
[group chat](group-chat.md#http) sends it. An activity entry carries
`id`, `kind`, `values`, `reason`, `actor` (`{ type, id, name }`, `type`
being `agent`, `user`, or `platform`), `run_id`, `tool_call_id`,
`source_guild_seq`, `source_in_chat`, and `created_at`. `values` holds
what changed, by kind:

| Kind | `values` |
|---|---|
| `created` | `title`, `summary` |
| `brief_changed` | `action` (`add`, `edit`, `remove`), `entry_id`, `before`, `after` |
| `spec_changed` | `version`, `bytes` |
| `updated` | `changes`: `[{ field, before, after }]` |
| `wait_ended` | `request_id`, `outcome` (`answered`, `withdrawn`), `state` |
| `note` | |

`source_in_chat` is false once the message an entry cites is no longer
in the chat.

A linked run carries `run_id`, `agent_id`, `agent_name`, `kind`,
`status`, `cost_usd`, `created_at`, and `linked_at`.

### Events

Each change to an objective publishes `guild.objectives.changed` on
the guild's stream, with `{ objective_id }`. Deleting an agent of the
guild publishes it with no id: any of the guild's objectives may have
changed ([Events](../architecture/orchestrator.md#events)).

### Code

`apps/orchestrator/src/objectives/` holds the domain,
`db/schema/objectives.ts` the tables, `db/objectives.ts` and
`db/objective-activity.ts` the queries, `toolbox/objectives.ts` the
tools, and `http/objective-routes.ts` the routes. What a person reads
and writes is in `objectives/operator.ts`, the timeline in
`objectives/timeline.ts`, and the shapes the API sends in
`objectives/views.ts`, and what a run's prompt holds in
`objectives/prompt.ts`; the app's copy of those shapes is
`apps/web/src/api/types/objectives.ts`.

In the app, `apps/web/src/api/queries/objectives.ts` holds the reads
and writes. `apps/web/src/features/objectives/` holds **New
objective** and the parts of an objective's page, and its
`objectives.ts` what those views compute: labels, sizes against
limits, and the lines of an activity entry. The Objectives tab and
the objective's page are pages of the guild, in
`apps/web/src/features/guild/pages/`. The chip that names an
objective on a message, a request, or a run is
`apps/web/src/app/ObjectiveChip.tsx`.
