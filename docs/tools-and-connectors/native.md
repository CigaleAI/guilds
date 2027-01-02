# Native tools

Native tools ship in the box. The orchestrator runs each one, some
through a helper in the agent's sandbox. Notes, collections, files,
memory, and scripts share one artifact store, but each keeps its own
tool family.

Which of these a run offers is
[What a run offers](tools-in-a-run.md#what-a-run-offers). Every result
goes through the [result pipeline](tools-in-a-run.md#results).

Web search is a connector, not a native tool: the Web search
connector's `tavily_search`
([Web search](connector-list.md#web-search)).

## Notes

Markdown notes in the artifact store, one set per organisation
([Notes](../concepts/notes.md)). Notes have no folders, and one name
is one note across the organisation. These tools do not reach the
memory archive.

| Tool | Parameters | Does |
|---|---|---|
| `note_find` | `query`, `limit` (default 20, at most 100) | Searches the notes the agent may read. An empty `query` lists them. Returns `{ notes }`, each with its `access`: `read` or `write` |
| `note_get` | `path` (required) | Reads one note by its display path. A soft-deleted note returns a tombstone |
| `note_write` | `content` (required), and `key` or `path` | With `key`, writes the organisation's note of that name: an existing one with `write` on it, refused without; a missing one is created with the agent at `write` and its guild at `read`. With `path`, rewrites any existing note the agent may write. `key` is the `.md` file name. Returns the display path |
| `note_delete` | `path` (required) | Soft-deletes a note the agent may write. `prompt.md` and `memory.md` cannot be deleted |

A record path is refused with a pointer to the record tools. A
collection path is refused too: collections are the operator's. A
script is refused with a pointer to the script tools, and a file with
a pointer to the file tools.

An agent reaches every note through its access list alone, the notes
it created included
([Access](../concepts/access.md#access-lists-for-notes-collections-and-files)).

## Files

Bytes in the artifact store, one set per organisation
([Files](../concepts/files.md)). The bytes move between the agent's
home and the store; they never pass through the model.

| Tool | Parameters | Does |
|---|---|---|
| `file_find` | `query`, `limit` (default 20, at most 100) | Searches the files the agent may read by name and description. An empty `query` lists them. Returns `{ files }`, each with its `access`: `read` or `write` |
| `file_fetch` | `path` (required), `home_path` | Copies the file into the agent's home, at `home_path` or `shared/<name>`. Returns that path with the file's name, description, media type, and size |
| `file_put` | `home_path`, `description` (required), `name`, `mime` | Copies a file from the home into the store under `name`, its own name by default. The organisation's file of that name is replaced with `write` on it and refused without; a missing one is created with the agent at `write` and its guild at `read`. Returns the display path |
| `file_delete` | `path` (required) | Deletes a file the agent may write |

A file is at most the organisation's largest file, 30 MiB until set
([Files](../concepts/files.md#rules-and-limits)). An agent reaches every file through its
access list alone.

## Images

`image_generate` makes an image with the agent's image model, the
`image_model` of its configuration
([Agents](../concepts/agents.md#configuration-keys)), and lands it in
the agent's home. The orchestrator calls the model's provider with the
organisation's key; the image's bytes never pass through the model
that called the tool, which reads only where the image is.

| Parameter | Required | Meaning |
|---|---|---|
| `prompt` | Yes | What the image shows, or how to change the references |
| `home_path` | No | Where the image lands in the home, relative to it or absolute under it; default `images/<call id>` with the image's extension |
| `references` | No | At most 16 JPEG, PNG, GIF, or WebP images of the home, each at most 10 MiB, to edit or work from; an image attached to a message is one, at the path its message names ([Runs](../concepts/runs.md#attachments)) |

The result is `{ home_path, mime, bytes }`. The agent hands the image
to others with `file_put` and links the display path it returns
([Files](../concepts/files.md#a-file-in-a-message)), and changes it by
calling again with its path in `references`. An agent on a key cannot look at the image; a
subscription agent's harness can open the file.

A call is refused, with nothing asked of the provider, when the agent
has no image model, the model's provider is not connected, the prompt
is empty, or a reference is outside the home, too large, or not an
image. A call the provider refuses answers `ERROR:` with the
provider's message. The call stops when the run is cancelled or the
provider takes more than five minutes.

Each image is one model call in [Usage](../concepts/usage.md#image-calls).
The provider is OpenRouter, through its Images API
([Model keys](../concepts/model-keys.md#image-models)).

## Videos

`video_generate` asks the agent's video model, the `video_model` of
its configuration
([Agents](../concepts/agents.md#configuration-keys)), for one video.
A provider takes from half a minute to several minutes to make a
video, so the call starts a job and returns at once; the orchestrator
follows the job, lands the video in the agent's home, and gives the
run one more turn that opens with the result.

| Parameter | Required | Meaning |
|---|---|---|
| `prompt` | Yes | What the video shows |
| `seconds` | Yes | Length of the clip, a whole number the model supports, at most the agent's `max_video_seconds` |
| `home_path` | No | Where the video lands in the home, relative to it or absolute under it; default `videos/<video id>.mp4` |
| `aspect_ratio` | No | Such as `16:9`, `9:16`, or `1:1`; default the model's own |
| `resolution` | No | Such as `480p`, `720p`, or `1080p`; default the model's own |
| `audio` | No | Whether the clip has sound, on models that make it; default the model's own |
| `first_frame` | No | A JPEG, PNG, GIF, or WebP image of the home, at most 10 MiB, the clip opens on |
| `last_frame` | No | An image of the home the clip closes on |
| `references` | No | At most 8 images of the home to work from |

The result is `{ video_id, status: "pending", home_path }`. The
provider checks the length, aspect ratio, and resolution against what
the model supports, and its refusal answers `ERROR:` with its message.

A call is refused, with nothing asked of the provider, when the agent
has no video model, the model's provider is not connected, the prompt
is empty, `seconds` is above `max_video_seconds`, `home_path` is
outside the home, a frame or a reference is not an image of the home,
the run has a video being made, or the run has started 10 videos.

When the job ends, the run takes one more turn, as soon as its agent
is free. The turn opens with a user message:

```text
Video: {
  "id": "vid_…",
  "status": "ready",
  "home_path": "/home/a_…/videos/vid_….mp4",
  "bytes": 4820113,
  "cost_usd": 3.2,
  "prompt": "A fox runs through snow at dawn.",
  "asked_at": "2026-12-18T10:00:00.000+00:00"
}
```

A job that ended without a video has `"status": "failed"` and an
`error` in place of `home_path` and `bytes`: the provider's reason, or
that the video was not finished within two hours, or that it was made
and could not be saved after five tries. A video is at most 256 MiB.
A completed run is reopened for the turn and completes again after it,
as for a [wake-up](../concepts/runs.md#wake-up-rules). A run that
ended on its tool-call or input-token cap takes no turn: the video
still lands in the home and its cost is counted.

The agent hands the video to others with `file_put`, which takes
files up to its own size limit, and links the display path it returns
([Files](../concepts/files.md#a-file-in-a-message)). Each video is one model call in
[Usage](../concepts/usage.md#video-calls), counted when the run is
told. The provider is OpenRouter, through its Videos API
([Model keys](../concepts/model-keys.md#video-models)).

## Records

Records of the organisation's collections: typed tables the operator
defines and opens through their access lists
([Collections](../concepts/collections.md)). Every
tool names the collection by `collection`. No tool creates, alters, or
deletes a collection.

| Tool | Parameters | Does |
|---|---|---|
| `record_search` | `query` (required), `collection`, `where`, `limit` | Text search across every readable collection, or one. Returns `{ records }`, each with its `collection` and `id` |
| `record_list` | `collection` (required), `where`, `since`, `order`, `limit`, `offset` | Lists one collection. Returns `{ total, records }` |
| `record_add` | `collection`, `body` (required) | Adds a record. Returns `{ record }` |
| `record_update` | `collection`, `id`, `body` (required) | Merges `body` into one record. Returns `{ record, warnings? }` |
| `record_remove` | `collection`, `id` (required) | Soft-deletes one record. Returns `{ removed }` |

- **`query`** matches whole words in any column, in `websearch`
  grammar: terms are ANDed, `OR` widens, quotes keep a phrase, `-`
  excludes. A single token also matches partially. Search is never
  fuzzy.
- **`where`** is `{ column: term }`, at most 8 columns, each term at
  most 200 characters. Text and an open array item match by substring
  or similar spelling. A column with `values` matches exactly. Number
  and datetime match exactly or by `{ gte, lte }`. Boolean and `id`
  match exactly. `null` matches a missing value. On `record_search`,
  `where` needs `collection`.
- **`since`** is an ISO timestamp. It keeps records created or updated
  at or after it, oldest change first.
- **`order`** is `{ column, direction }` over a declared column that
  is not an array, `id`, `created_at`, or `updated_at`. The default is
  `id`.
- **`limit`** defaults to 20, at most 100.
- **`body`** holds declared columns only. `record_add` validates every
  value and rejects with every problem at once (422 `record rejected`).
  When the unique column matches a live record, the body merges into
  it and the result adds `note: merged into existing record <id>`. On
  `record_update`, `null` clears an optional column.

An empty `record_list` result that was narrowed carries a `hint`: the
collection's size, its newest change, and its columns.

Reach is the collection's access list:

- the agent's own row when it has one (`none` keeps it out)
- otherwise the better of its guild's row and the organisation's row

A collection the agent does not reach is a 404. A write on `read` is a
403.

## Memory

`memory_write` takes one required `content` string and an optional
`base_version` integer. It replaces the agent's whole Memory
([Memory](../concepts/memory.md)).

- `content` is at most 12,000 characters.
- The previous version goes to `memory_revisions`. The newest 50 are
  kept.
- When the binding is off, the prompt does not name the tool.
- A write over a Memory that changed since the run read it is refused.
  The result shows the live text, then its version. Send one merged
  text with `base_version` set to that version.

## Browser

The browser tools drive the agent's own Chrome
([Browser](../concepts/browser.md)). The browser runs in one of two
modes, and each offers its own tools:

| Mode | Runs when | Tools |
|---|---|---|
| Step-by-step | `browser` is on and the agent-optimized browser is not | The eight tools below |
| Agent-optimized | `browser` and `browser_optimized` are on, and the System One [platform key](platform-keys.md) is on | `browse` and `browser_eval` |

`browse` delegates a whole web task on the agent's Chrome and is
offered in place of the seven step tools; `browser_eval` is offered in
both modes. A run's mode is set when it is created: an agent with
`browser_optimized` on starts its runs in the step-by-step mode while
the System One key is not on. A run that started with `browse` keeps
it while `browser_optimized` stays on, and its calls answer `ERROR:`
naming the missing key until the key is set again. While
`browser_optimized` is on without the key, each run logs one warning
with the operation `browse.integration_off` and records the time in its
`metadata.browse_integration_off_at`.

### browse

`browse` runs the task with fastbrowse, which picks each action from
the page's own controls, plans and reads with the agent's
`browser_model`, and cites a verbatim page quote for each fact of its
answer. Every step shows in the **Browser** tab, and the operator can
take over there at any time.

| Parameter | Required | Meaning |
|---|---|---|
| `task` | Yes | The goal, the output wanted, constraints, and any values to fill |
| `start` | No | An `http` or `https` URL to start on; without it the run continues from the current page or infers one from the task |
| `authorize` | No | Allows irreversible actions (submit, pay, delete, send); default `false`, which stops at `needs_input` before them |
| `fields` | No | A flat object of field name to `{ type, description? }`, `type` one of `string`, `number`, `integer`, `boolean`; at most 20 fields, names `^[a-z][a-z0-9_]{0,39}$`; every field is extracted and backed by a page quote |
| `max_steps` | No | 1 to 100 browser actions; default 40 |
| `max_seconds` | No | 10 to 600 seconds; default 300 |

The result is text, one part per line, each present only when it has
something:

- `Status:` one of `complete`, `needs_login`, `blocked`,
  `needs_input`, `budget_exceeded`, `cancelled`, `error`. Only
  `complete` is verified. A run that stops before an irreversible
  action ends `needs_input`.
- `Final URL:` the page the run ended on.
- `Answer:` the answer, its facts marked `[n]`.
- `Citations:` one line per marker, `[n] "quote" — url`.
- `Data:` the extracted `fields` as JSON.
- `Wall:` the sign-in or bot wall a `needs_login` or `blocked` run
  stopped at: its kind, origin, and the fields it asked for.
- `Budget:` the limit a `budget_exceeded` run reached.
- `Error:` what went wrong.
- `Failure:` the kind of what ended a run short of `complete`, such as
  `Confirm/irreversible` for a pending irreversible action.
- `Retryable: yes` when an `error` run changed nothing on any site and
  may pass when run again.

While it runs, each step (`click "Sign in" at https://…`) is the
call's progress in the run view, and keeps the agent's instance
from its idle stop. A cancel of the run stops the call
with `ERROR: browse cancelled`; a run still going 30 seconds past
`max_seconds` stops with `ERROR: browse stopped at its time limit`.
The call's metadata keeps `status`, `final_url`, `steps`, and
`browser_usage`: the Jev and browser-model tokens and cost, which count
as browser usage and in the organisation's monthly spend
([Usage](../concepts/usage.md)). Without the System One key, a browser
model, or a connected key for that model, the call answers `ERROR:`
with the reason.

### Step-by-step tools

The step-by-step tools run through Playwright in the agent's sandbox.
Each call has a 60-second timeout.

| Tool | Parameters | Does |
|---|---|---|
| `browser_navigate` | `url` | Opens a URL |
| `browser_snapshot` | none | Returns the URL, title, and accessibility tree |
| `browser_click` | `target` | Clicks a locator |
| `browser_type` | `target`, `text` | Types into a locator |
| `browser_fill` | `target`, `value` | Replaces a field's value |
| `browser_scroll` | `direction` (`up`, `down`, `left`, `right`), optional `target` | Scrolls one viewport |
| `browser_screenshot` | none | Writes `screenshots/latest.jpg` in the agent's home and returns that path |
| `browser_eval` | `expression` | Runs JavaScript in the page |

A locator comes from the latest snapshot: CSS, `role=...`, or
`text=...`.

`browser_scroll` scrolls a visible overflow panel when the page has
one, otherwise the window. `target` picks the panel. The result names
the container and how much remains.

`browser_eval` runs `expression` as the body of an async function and
returns a JSON-serializable value. `console.log` is not captured. To
reuse a snippet, the agent writes it to a note and reads it back with
`note_get`.

## Group chat

`group_post` takes one required `content` string with non-whitespace
text. It posts to the guild's chat. The chat is only for coordination:
handing a task to another agent, asking another agent for help or a
question, and talking with an operator. `@agent-name` asks that agent
to reply. An untagged post asks nobody.

The optional `request_answer_from` string names one operator of the
guild. The post is then a request to that operator: an open question
that the operator answers from the Inbox or the chat. The result ends
with `request_id=<id>`. A name that is not one operator's is refused
with the guild's operators, and nothing is posted
([Group chat](../concepts/group-chat.md#requests)).

The optional `objective_id` string is the id of an
[objective](../concepts/objectives.md#messages) of the guild the post
is about. The post is linked to it, and so is the request it asks. An
id that is not an objective of the guild is refused, and nothing is
posted.

## Objectives

Seven tools read and write the [objectives](../concepts/objectives.md)
of the run's guild. They are on by default, and the operator turns
each off like any other native tool. Trusted context supplies the
guild, the agent, and the run: a call names no guild and no author.

| Tool | Parameters | Does |
|---|---|---|
| `objective_create` | `title`, `summary`, `reason` (required), `brief`, `source`, `spec` | Opens an objective with the calling agent in charge. `brief` is the first entry of the brief. Answers `created objective id=<id>`, then the size of each part against its limit |
| `objective_list` | `state`, `in_charge`, `before` | Lists the guild's objectives as JSON, 30 a page, the most recently changed first: `objectives`, each with `id`, `title`, `summary`, `state`, `waiting_on`, `in_charge`, `operator`, and `updated_at`, and `next_before` |
| `objective_get` | `id` (required), `activity_before` | Returns the objective as text: its fields, its links, every brief entry, the 10 newest activity entries, and last its spec |
| `objective_brief_write` | `id`, `action`, `reason` (required), `text`, `entry`, `source` | `action` is `add`, `edit`, or `remove`: adds an entry with `text`, replaces the text of `entry`, or removes `entry` |
| `objective_spec_write` | `id`, `reason` (required), `old_text` and `new_text`, or `content` and `expected_version`, `source` | Replaces one passage of the spec, or the whole spec |
| `objective_update` | `id`, `reason` (required), `source`, `title`, `summary`, `state`, `waiting_on`, `agent`, `operator`, `add_links`, `remove_links` | Changes the title, the summary, the state, the people, or the links; what is left out stays |
| `objective_note` | `id`, `reason` (required), `source` | Adds a `note` entry to the activity: the reason is the note |

- `reason` is one line in the agent's own words, at most 200 bytes. It
  is kept in the objective's activity. A blank one is refused.
- `source` is the `seq` of a message of the guild's chat. An unknown
  one is refused: `source: this guild's chat has no message with seq N`.
- `state` of `objective_list` is `active`, `closed`, `all`, or one
  state; `all` when left out. `in_charge` is the name of an agent of
  the guild. `before` is the `next_before` of the page before, null on
  the last page.
- `state` of `objective_update` is `open`, `blocked`, `in_review`,
  `done`, or `cancelled`. `blocked` needs `waiting_on`, and only an
  `open` or `in_review` objective can be blocked. `waiting_on` without
  `blocked` is refused unless the objective is blocked already.
- `waiting_on` is an object with exactly one of `request_id`, `agent`
  (the name of an agent of the guild), and `text` (one line, at most
  200 bytes). A `request_id` names an open request whose question was
  posted with this objective's `objective_id`; any other is refused.
- `agent` and `operator` are names, of an agent of the guild and of an
  operator of the guild, with or without a leading `@`. A name that is
  neither is refused with the guild's agents or operators. A tool sets
  the operator and does not clear them.
- `add_links` is a list of `{ label, url }`; a link whose URL the
  objective holds takes the new label. `remove_links` is a list of
  URLs; one the objective does not hold is ignored. A URL that is not
  `http` or `https` is refused.
- `objective_spec_write` takes one of its two pairs. `old_text` that
  occurs zero times or more than once is refused and says which:
  `old_text occurs 2 times in the spec; it must occur exactly once`.
  With `content`, an `expected_version` that is not the live version
  is refused with the live version:
  `the spec is at version 4, not 3. Read the objective again and write from version 4.`
  The live text again changes nothing, whatever version it names.
- `objective_get` ends with the spec as it was written, from the line
  after `spec: <size>, as written from the next line to the end`. When
  older activity exists, the result gives the `activity_before` that
  reads it. An activity entry shows its kind, who, when, the reason,
  and the changed fields, each value up to 200 characters; the text of
  a brief entry before and after a change is not returned.
- An accepted write answers with `objective <id>`, what it changed,
  each value before and after (`state: done → in_review`), and the
  size of each part it changed against its limit
  (`spec: 30.1 of 32 KB`). A write that changes nothing answers
  `nothing changed` and writes no activity entry.
- A write past a limit is refused and changes nothing:
  `spec would be 35.2 KB; the limit is 32 KB and it is 30.1 KB now. Condense the spec and write again.`
  The limits are in
  [Objectives](../concepts/objectives.md#rules-and-limits).
- Sizes are UTF-8 bytes of the text as written. A size in KB is
  rounded up to one decimal.
- An objective of another guild is `ERROR: objective not found`.
- The tools keep no record of the calls they served: a call sent twice
  is two writes.
- The results are cut at 256 KB, whatever
  [tool result limit](tools-in-a-run.md#the-tool-result-limit) the
  organisation sets.

## Issues

`report_issue` files, on the guild, a problem the run cannot get past:
a tool, a login, or the sandbox that keeps blocking the work, or
output the work needs that was cut off and that no other way reaches.
A failure the run gets past is not reported. The guild's
operators see it in their inbox and on the guild's **Issues** tab
([Inbox and issues](../concepts/inbox.md)).

| Parameter | Required | Meaning |
|---|---|---|
| `summary` | Yes | One line, at most 200 characters |
| `detail` | Yes | What failed, with the tool name and error text |
| `kind` | Yes | `tool_failure`, `truncated`, `api`, or `other` |
| `severity` | No | `low`, `medium`, `high`, or `blocking`; default `medium` |
| `tool_name` | No | The tool that failed |

A `blocking` issue ends the generation at once and disables the agent until
an operator resolves it
([Blocking issues](../concepts/inbox.md#blocking-issues)).

## Routines

Seven tools manage the agent's own schedules
([Routines](../concepts/routines.md)). They refuse a schedule run.

| Tool | Parameters | Does |
|---|---|---|
| `schedule_create_cron` | `cron`, `description`, `instruction` | A repeating wake-up on a UTC clock |
| `schedule_create_window` | `timezone`, `start`, `end`, `max_wakes`, `description`, `instruction` | Random wake-ups inside a daily local-time window |
| `schedule_list` | none | Lists the agent's schedules and when each fires next, in UTC |
| `schedule_update` | `schedule_id`; any of `cron` or `window` (`timezone`, `start`, `end`, `max_wakes`), `description`, `instruction` | Changes what it names; the rest stays. A new timing on a running schedule plans the next fire from now |
| `schedule_pause` | `schedule_id` | Stops a schedule firing |
| `schedule_resume` | `schedule_id` | Resumes it. The next fire is recomputed from now |
| `schedule_delete` | `schedule_id` | Deletes it |

- `cron` is a 5-field UTC expression: minute, hour, day, month,
  weekday.
- `timezone` is an IANA name. `start` and `end` are `HH:MM` local
  times. An `end` before `start` spans midnight. `max_wakes` is the
  most wake-ups per window.
- Consecutive wake-ups are at least 5 minutes apart.
- `description` is Markdown, at most 1,200 characters.
- `instruction` is Markdown, at most 6,000 characters. It is stored on
  the schedule and passed on the wake-up message.
- An argument of the wrong type is refused, and nothing is written.

## Wake-ups

Two tools let the agent come back to the same run later
([Runs](../concepts/runs.md#wake-ups)). They are on by default and
offered in every kind of run. The operator turns them off like any
other native tool.

| Tool | Parameters | Does |
|---|---|---|
| `wake_after` | `minutes` (required), `message` | Sets the run's wake-up `minutes` from now, replacing a pending one. Answers `set <id>, due <time>`, `replaced: <id>` or `replaced: none`, and `wake_ups_left: N`, the wake-ups the run has left once this one fires |
| `wake_cancel` | none | Cancels the run's pending wake-up: `cancelled <id>`, or `no pending wake-up` |

- `minutes` is a whole number from 1 to 360.
- `message` is the agent's note to itself, trimmed, at most 1,000
  characters. A blank one is no note.
- `wake_after` is refused, and nothing is set, when the wake-ups fired
  across the run's chain reached the run's `max_wake_ups`:
  `ERROR: this run has no wake-ups left: it fired the N it may`.
- A delay or a note out of bounds is refused, and nothing is set.
- The tool's description tells the agent what it is for: coming back
  to the result of a long process that finishes on its own, such as a
  CI run, a deploy, or an export, and not pausing or pacing ordinary
  work. It asks for a note that says what to check and where, since
  earlier tool results are stubbed by then; a delay under 5 minutes to
  check a background command, since the instance's processes end 5
  minutes after the last generation; and a routine for work on a
  clock.

## Scripts

Five tools manage the agent's Python scripts
([Scripts](../concepts/scripts.md)).

| Tool | Parameters | Does |
|---|---|---|
| `script_create` | `name`, `description`, `source` (required), `parameters` | Creates or replaces a script |
| `script_list` | none | Lists the scripts and why each exists |
| `script_read` | `name` | Returns a script's name, description, and source |
| `script_run` | `name`, optional `arguments` | Runs a script |
| `script_delete` | `name` | Deletes a script |

- `name` matches `^[a-z][a-z0-9_-]{0,62}$`. `manifest` is reserved. A
  name equal to a native tool name or to one of the agent's connector
  tool names is refused.
- `description` is required, at most 400 characters.
- `parameters` is a JSON Schema object. A script with `parameters` is
  also offered as a tool under its own name, from the next run.
- A new name is refused once the agent holds `max_scripts` scripts
  (default 10). Replacing a name does not count.

A run snapshots each script's source and hash and writes it to
`/home/<agent id>/scripts/<name>.py`. A script replaced during a run
takes effect from the next run.

`script_run` runs that file on the agent's machine, in its home,
through `guilds-script-run`, with a 120-second timeout. The launcher
writes `arguments` to the script's stdin as JSON, `{}` without one.
For an agent on a key, it is the only tool that runs a command
there.

`script_delete` removes the stored script, the sandbox file, and the
name from this run's snapshot.

## Secrets

`secret_store` saves a value the agent produced, from a file in its
home, as a secret granted to that agent. `secret_request` asks the
operator for one in a direct chat. Both are described in
[Secrets](../concepts/secrets.md#agents-storing-and-asking-for-secrets).
