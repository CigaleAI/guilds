# Prompt

The Prompt is the operator's standing purpose for one agent. It says
what the agent is for and how it should work: its role, its rules,
what good output looks like. Every run of the agent carries the Prompt
in its [system prompt](system-prompt.md).

Only the operator writes the Prompt. The agent reads it and follows it,
but never changes it. What the agent learns on its own goes to its
[Memory](memory.md) and its [notes](notes.md). Keeping the two apart
makes both easy to read: the Prompt is what the operator asked, Memory
is what the agent chose to remember.

## When you use it

- You create an agent and describe its job.
- You change how the agent works: a new rule, a new output format, a
  different priority.
- You want a long rule set, or a shared one, in every run: you write
  it in a [note](notes.md) and embed the note in the Prompt.
- You want the agent to read a note only when its work needs it: you
  reference the note in the Prompt.

The Prompt is standing guidance. It is not a question for the agent to
answer, and it is not a reason for the agent to post in
[group chat](group-chat.md).

## How it works

### Where it comes from

A new agent's Prompt starts from the focus given when it was created.
Without a focus, it starts from a short repository template that asks
the agent to assist the user and collaborate with the guild members.

The orchestrator reads the Prompt when a run is created and puts it in
the `<agent_prompt>` section of the system prompt. Changing the Prompt does not
change runs that already exist.

Every save keeps the previous text as a version. The operator can
look at any earlier version and restore it.

### Embeds

An embed pulls a note into the Prompt when a run starts. It is written
`![[display-path]]`, where the display path names a note
([Artifacts](artifacts.md)).

```mermaid
flowchart LR
  T["Prompt<br/>![[…/style-guide.md]]"] -->|"run starts"| P["system prompt<br/>Prompt section with the note's text inlined"]
  N["note style-guide.md<br/>![[…/glossary.md]]"] -.->|"one more hop"| P
```

- The note's text replaces the embed, inside an element named after
  the note, so the agent sees where it came from.
- Embeds inside that note are inlined too, one more hop. Embeds
  deeper than that stay as text.
- An embed of a [collection](collections.md) becomes the collection's
  name. Its records are not inlined.
- The same note embedded twice is inlined once. Later embeds of it
  become its title.
- An embed is resolved as the agent. A note or collection is
  inlined only when its access list gives the agent, its guild, or
  the organisation `read` or `write`
  ([Access](access.md#access-lists-for-notes-collections-and-files)).
- An embed the agent cannot reach is replaced by a short marker that
  names the path and says the file is not reachable. The run starts,
  and the agent can report the link.

### References

A reference links a note without putting its text in the prompt. It
is written `[[display-path]]`, without the `!`. The run gets the link
as written. The agent's Guidelines tell it to read a referenced note
with `note_get` when its work needs it.

Use an embed for short rules every run needs. Use a reference for a
long note, a note the agent only needs on some runs, or a note the
agent revises. A reference adds nothing to the 64 KB of embedded text.

A display path written in the text without brackets names that file
the same way: the run gets the path, not the file's text. A
`[[name]]` that is not a display path is plain text. A file name, or a
line like "inlined from: …", is not an embed either. Prompt Studio's
**References** view draws each referenced or named file beside the
embeds ([Prompt Studio](prompt-studio.md#state)).

### Columns

A Prompt names a table's column as `` `table.column` ``, in code. The
agent finds the column, its type, and its description in State.

Prompt Studio and the [Guild builder](guild-builder.md) put durable
rules in notes the operator can inspect, and embed them in the Prompt
only with `![[display-path]]`. Both write a Prompt to one shape: an
opening line, then Inputs, Work, Outputs, and Files, in headings and
bullets, about 300 words, with nothing the agent's Guidelines, State,
or Memory section already say.

### An embed the agent cannot reach

An embed reaches a file when it names a live note or collection that
the agent can read. The agent cannot tell a missing file from one it
cannot read, so every other embed is handled the same way: the run
starts, and the marker takes the embed's place. The app marks the
link in three places (see below).

A note that a live Prompt embeds cannot be deleted. The check reads
Prompt text only, so an embed can still stop reaching a file:

- the note's access list does not give the agent, its guild, or the
  organisation `read` or `write`;
- a note embeds another note, and that note is deleted;
- the path names something that is not a note or collection, such as
  Memory or a record;
- the link is not a display path, such as a leftover `recipe:` link or
  a path without its `org/<org_id>/` start.

A Prompt whose embeds hold more than 64 KB of note text cannot start a
run until the embeds are cut down.

Prompt Studio's **References** view shows each of these, at the hop
where the agent's run meets it ([Prompt Studio](prompt-studio.md#state)).

## In the app

The agent's **Prompt** tab edits the Prompt.

- The editor has **Edit** and **Preview** modes. The tab opens in
  Preview; double-clicking the text switches to Edit. Save, or
  Cmd/Ctrl+S, writes the Prompt. **Discard** drops the edits.
- **Insert › Note** opens a picker of the notes on the agent's page,
  in its two sections, **Guild notes** and **Shared with this guild**,
  each note with the tag the agent's **State › Notes** gives it
  ([Notes](notes.md#in-the-app)). A note the agent cannot reach is
  greyed and cannot be inserted. **Embed** or **Reference** above the
  list chooses how the note is inserted at the cursor:
  `![[display-path]]` or `[[display-path]]`. The info button next to
  it explains the difference. When the agent's notes, or the tables,
  fail to load, the picker shows the error in place of the list, and
  no embed is marked from that list.
- **Insert › Table** inserts the chosen collection as
  `![[display-path]]`. The preview lists its columns.
- **Insert › Column** lists the tables, then the chosen table's
  columns with their type and description. The chosen column is
  inserted as `` `table.column` ``.
- In Preview an embed shows as a filled chip and a reference as an
  outlined chip with a link icon. A collection chip shows the
  collection's name. Clicking a chip opens a preview of the file.
- An embed the agent cannot reach is marked, including one it
  reached when it was inserted and lost since. An embed of a note
  hidden from you is marked too, since the agent's page you see
  does not list it. A banner, **The Prompt embeds files this agent
  can't reach**, names each embed the server's check of the saved
  Prompt finds broken.
- The **Version** picker lists the live version and every earlier one,
  with when it was replaced and by whom. An earlier version shows as
  **Text** or **Compare with live**. **Restore v*N*** makes it the
  live Prompt again, as a new version.
- When another save lands while you edit, your text is kept and a
  banner offers **Compare**, **Keep mine**, and **Use theirs**.
- A provenance strip says who changed the Prompt last
  ([Artifacts](artifacts.md#every-change-is-recorded)).
- Leaving with unsaved edits asks first.

An embed the agent cannot reach is also marked on the agent's row in
the sidebar and in the agent inspector's header (**Not reachable from
the Prompt**).

### Guild prompt map

Open the guild's **Prompt map** tab to see agents, their routines and the
notes and tables their prompts link to. A shared note appears once,
with arrows from each prompt that uses it. Solid lines show routines
and embeds in the colours of the legend. Dashed lines show references.
The map follows links in notes, including those beyond the two levels
a run inlines.

Drag the background to pan, zoom in or out, or choose **Fit map**.
Select an agent from **All agents** to focus on its prompts. Hover
over an icon or focus it with the keyboard to highlight its links.

Each icon opens in **Preview**. Choose **Edit** to change an agent's
Prompt, a routine's instruction or a note. The Prompt also has a version
history. Closing an editor with unsaved changes asks first.

Use the play button on a routine or **Trigger now** in its preview to
[run it once](routines.md#triggering-now), even while automatic wake-ups
are off. Save or discard any instruction edits before starting the run.

Prompt Studio drafts Prompt changes for the operator to review and
publish ([Prompt Studio](prompt-studio.md)).

The **System** tab of a run's transcript shows the Prompt as it was at
run creation, embeds inlined
([Run transcript](run-transcript.md#three-tabs)).

## Rules and limits

| Rule | Value or behaviour |
|---|---|
| Who writes the Prompt | operators only; agents never |
| Size | 256 KB |
| Earlier versions kept | 50 |
| Saving the same text | nothing changes, no version is added |
| Embed depth | the Prompt's embeds and one more hop |
| Embedded text per Prompt | 64 KB in total, excluding references |
| An embed the agent cannot reach | the run starts with a marker in its place |
| More than 64 KB of embedded text | the agent cannot start a run |
| Deleting a note a live Prompt embeds | refused |
| Deleting `prompt.md` | refused |

## Reference

### Storage

The live Prompt is on the agent row: `agents.prompt`, with `prompt_version`,
`prompt_hash`, and `prompt_updated_at`. It is not an artifact. Its display
path, `org/<org_id>/agents/<agent_id>/prompt.md`, is virtual.

Each save that changes the text archives the previous text to
`prompt_revisions` (`version`, `content_text`, `replaced_at`,
`replaced_by_type`, `replaced_by_id`, `replaced_by_name`), keeping the
newest 50. An empty previous text is not archived. Each save appends
a `file_changes` row ([Artifacts](artifacts.md#file-provenance)).

A new agent's Prompt is its focus, or the template `prompt.md` in
`TEMPLATES_ROOT` (`apps/orchestrator/src/prompts/prompt.md` by default),
or a one-line default Prompt when that file does not exist. A `prompt.md`
that exists but cannot be read fails the agent's creation.

The run's system row metadata records `prompt_source`: the Prompt's
`version`, `hash`, and `display_path`, `has_embeds`, `embeds`, each
note the run inlines with its `display_path`, `version`,
`content_hash`, and `kind`, and `collections`, the display path of
each collection the agent can read that the Prompt embeds directly or
through a note it inlines. The run row's `metadata` holds
the same `prompt_source`.

### Embed expansion

`apps/orchestrator/src/artifacts/embeds.ts` expands embeds at run
creation:

- The load is as the agent, so the note's access list decides what
  is inlined. Depth is 2. The budget is 64 KB of embedded note text in
  total.
- Each note body is wrapped in an element named after its file name
  without `.md`, reduced to letters, digits, `_`, and `-`, with a
  `path` attribute:

  ```text
  <style-guide path="org/o_…/style-guide.md">
  …note text…
  </style-guide>
  ```

- A name that would clash with a prompt section (`guidelines`,
  `agent_prompt`, `state`, `objectives`, `memory`), with the element
  of one objective (`objective`), or with the marker (`unreachable`),
  or cannot open an element, is prefixed `note-`. An empty name becomes
  `note`.
- A collection path the agent can read becomes the collection name.
- A path already inlined becomes the note's title (or its key
  without `.md`).
- Any other embed becomes the marker, with the path escaped:

  ```text
  <unreachable path="org/o_…/style-guide.md" message="This file is not reachable." />
  ```

  This covers a path that is missing, deleted, out of the agent's
  reach, not a display path, or not a note or collection.
- Where an operator is shown the expansion, the Studio inspector and
  `studio_get_agent_context`'s `effective_prompt`, it is read as the
  agent too, and a note, file, or table hidden from that operator, by
  its rows or by its home ([Access](access.md#access-lists)), becomes
  the marker as well. The run itself still inlines it.

A run is refused with 422 `embed budget exceeded` when the embeds hold
more than 64 KB of note text.

Deleting a note that a live Prompt embeds is 409
`note is embedded in prompt (<agent ids>)`.

Recipes write embeds and references in a recipe-local form,
`![[guild/…]]`, `[[org/…]]`, or `![[agent/<role>/…]]`, which apply
rewrites into display paths ([Recipe format](recipe-format.md),
[Applying recipes](applying-recipes.md)). A live Prompt that still
holds a `recipe:` link or a missing file shows as not reachable.

### HTTP

```text
GET  /api/agents/:agent_id/notes/prompt.md    { path, display_path, content, version, revisions }
PUT  /api/agents/:agent_id/notes/prompt.md    { content, expected_version? }
GET  /api/guilds/:guild_id/embed-status       { agents: [{ id, broken_embeds }] }
GET  /api/org/embeddable-notes?agent_id=…     { own, shared }: the notes the Insert picker offers, with the agent's mode
```

- The Insert picker reads the agent's page sections, each note with
  its text, its `home`, and the agent's `viewer_mode`
  ([Notes](notes.md#http)).

- `revisions` lists the earlier versions newest first:
  `{ version, content, replaced_at, replaced_by_name }`.
- A `PUT` whose `expected_version` is not the live version is 409
  `version conflict`. A non-integer `expected_version` is 422.
- A write that does not come from an operator is 422
  `prompt is not writable`. More than 256 KB is 422
  `write exceeds 256 KB`.
- `DELETE` on `prompt.md` is 422 `cannot delete this file`.
- `broken_embeds` lists each embed of the agent's Prompt, and of the
  notes its run inlines, that the run replaces with the marker. The
  check is made as that agent, so it includes the files the agent's
  access lists keep it from.
