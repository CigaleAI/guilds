# Run transcript

The run transcript is how the operator reads a [run](runs.md) in the
agent's **Chat** tab. It shows the prompt the run started from, the
tools it was offered, and every step the agent took, in order. Each
step shows the model's reasoning, the tools it called, and what each
call returned.

The transcript renders the run's stored rows, so it shows exactly
what the agent saw and did. Usage figures on it come from the same
rows ([Usage](usage.md)).

## When you use it

- You check why an agent did something: the prompt it saw, the
  reasoning, and the results it acted on.
- You look for what failed: a tool error, a cap, a provider error.
- You follow a long run while it works, step by step.
- You answer an agent that asked for a secret.

## How it works

### Three tabs

The transcript has three tabs:

- **Conversation**, open first: the messages and run flows.
- **System**: the composed system prompt, one card per section
  (`<guidelines>`, `<agent_prompt>`, `<state>`, `<objectives>`,
  `<memory>`) ([System prompt](system-prompt.md)).
- **Tools**: the tools the run was offered, with their count on the
  tab.

Above the tabs, a run linked to [objectives](objectives.md#runs)
shows one chip per objective, with its title. A chip opens the
objective.

A run without a system message has no System tab. A run without
offered tools has no Tools tab. In the System tab, each section shows
its tagged parts as nested cards: JSON as a folding tree, the rest as
Markdown. Each section and each part has a copy button. Note embeds
in the Prompt show as their inlined bodies, the nested hop included.
A system message that holds its Prompt in a `<task>` element shows it
as the `<task>` section. A run about objectives shows its
`<objectives>` section, each objective as a nested card.

### Messages

- Operator messages and final replies are bubbles. An operator
  message shows its images above its text.
- A run woken by the group chat opens with a note, **Woken by the
  group chat**, with the message number and its author. A run woken by
  a routine opens with **Woken by a routine**.
- A fired wake-up is its own row, never an operator bubble: **Woken by
  its wake-up · set `<time>` for `<time>`**, in the operator's time
  zone, with the note the agent left itself under it
  ([Runs](runs.md#wake-ups)). A `wake_after` call reads **Wake in N
  minutes**, a `wake_cancel` call **Cancel wake-up**.
- A system row after the system prompt shows as an info banner,
  **System note**.
- A reply with reasoning shows it as a collapsed block above the text.
  While the agent generates, reasoning streams into that block. The
  block collapses when the reply starts.
- A reply cut by `finish_reason: length` says the output token limit
  was reached.
- A reply that records usage ends with a line of its tokens and its
  cost, such as **120 tok · $0.0020**, with input, output, and the
  cache's reads and writes on hover. A subscription agent's reply
  records its whole turn's tokens and reads **on the subscription** in
  place of a cost. A turn that ended before its CLI reported its total
  reads **at least** before the tokens of the model calls the CLI
  reported, and one whose CLI reported none reads **tokens not
  reported** ([Usage](usage.md#cost-of-a-harness-turn)).
- While the agent generates and nothing has streamed yet, the
  transcript shows the agent's avatar, three pulsing dots, and
  **`<name>` is thinking…**. Once text streams, three pulsing dots sit
  under it until the generation ends.

### Run flows

Consecutive model steps that called tools render as one **run flow**
per generation. Its header shows:

- the title, **Generation N**, which names the model on hover, and
  how the generation ended: **Done**, **Running…**, or its error
  count
- its time (model and tool time on hover), steps, tool calls, failed
  calls, tokens, and cost: the model replies' cost and the spend of
  any tool result that records one, such as a `browse` call's; a
  harness turn on the subscription has no price, so it shows none
- a toolbar

Below the header, the generation reads down a rail as one block per
model step. Each block sits on a dot. The dot is plum when a call
failed, and pulses while a call runs. A step is reasoning, then calls, and
sometimes text the model wrote alongside them. The model's final reply
has no calls, so it is a bubble after the flow, not a step.

An error recorded for the generation shows as a red banner at the
bottom of its flow, with the message and the operation.

### Steps

A step's header names what its calls did, one short line per call,
such as **Read** and a path or **Run** and a command. Calls in a row
that open with the same verb share it: **Read a.md, b.md · Run ls**.
Cues follow:

- the kinds of the calls: read, write, execute, and so on
- a **wrote** or **ran script** tag
- an **N failed** tag when any call failed
- a wrench with the call count
- the step's time, with model and tool time on hover

Hovering the header adds the step's tokens and cost, its tool
results' spend included. A step cut by
`finish_reason: length` carries **max tokens**. Any finish reason
other than stopping or calling tools is tagged too.

Under the header sits the text the model wrote alongside the calls,
as muted lines. A folded step shows two lines of plain text. An open step adds its name, **Step N**, and shows in
order:

- a **thinking** line for its reasoning, folded to its opening line;
  **more** unfolds a longer one, with a copy button
- the calls it requested. A single call is its card. Several calls
  from one model turn are a batch: their cards, numbered in the order
  they ran, held by one bracket. The calls of a batch run one after
  another, with no model turn between them.

Two or more steps in a row with no text compact into
one block on a stack: **N steps**, with the same cues over all their
calls. Opening it shows them as step blocks on a rail of their own.

A block that holds a running call, or the call the view was opened
on, starts open.

### The toolbar

- **Writes** and **Errors** open the blocks that hold calls that
  changed tracked state, or failed calls, and dim everything else.
  Each carries its count, as does **All**, which keeps every call.
- In a generation a subscription agent's harness ran, the harness's
  name and **Guild** do the same for the calls the harness made and
  the calls of the Guilds tools ([Harness turns](#harness-turns)). A
  generation a model ran has neither.
- **Expand all** opens every block and unfolds every reasoning line.
  **Collapse all** folds them back and returns to **All**.
- **Hide thinking** drops the reasoning from open steps.
- **Jump to answer** scrolls to the last text the model wrote in the
  flow.

Tracked state is a note, memory, record, collection, or script that a
call created, edited, or deleted. Commands, script runs, posts, schedules, and browser
actions are not writes.

### Tool calls

Tool calls are coloured by kind: memory, read, write, execute, act,
post, connected. A call that is still running shows a spinner in
place of its result mark.

- A call a subscription agent's harness made carries the harness's
  logo before its name; hovering it reads **Called by** and the
  harness, with **on an MCP server it loaded** for a call of such a
  server's tool ([Harness turns](#harness-turns)). A call of a Guilds
  tool carries none, so a run of an agent on a model key shows no
  logo.
- A call that changed tracked state carries a **wrote** tag. A
  `script_run` call carries a **ran script** tag.
- A `note_write`, `memory_write`, or `script_create` call carries a
  chip naming the note, memory, or script it wrote. The chip opens it
  in the agent's State tab.
- A `secret_store` call reads **Stored NAME**. A `secret_request` call
  reads **Asked for NAME**.
- A `browse` call reads **Browse**, or **Browse from** and its start
  address, then its status when it did not complete, and its cost.

While a call runs, its latest six progress lines show under its
card, such as each step of a `browse` call.

Opening a call expands its card onto its arguments and result. Each
shows as a folding JSON tree or raw text, with a copy button. Its
metadata follows: call id, the harness that called it, duration,
output filter, exit code, stored bytes, and tool calls left. The call's kind and level sit beside the views.

Progress lines are live only. They stream while the run view is open
and are not stored, so a reload shows the call without them until the
result lands.

### Changes

A run whose turns changed a repository ends with a **Changes** panel:
each turn's repositories with their branch and diffstat, and **Show
diff**, which fetches that turn's diff from the agent's machine; a turn
that changed no file shows the branch and head commit it moved in
place of a diff ([Reviewing changes](coding/reviewing-changes.md)).

### Harness turns

A [subscription agent](agents.md#model-source)'s generation is a turn
of its harness, and reads like any other: each message the harness
wrote while it called its own tools is a step, each of those calls is
a call card with its input and result, and its last message is the
reply bubble ([Runs](runs.md#harness-turns)). Its rows carry
`from_harness`, and each call the harness made carries its logo. A
call of the run's Guilds tools, which the harness makes on the
orchestrator's MCP server, reads as a model's call of that tool does,
with no logo. The run's error banner names a turn that did not end
cleanly, such as `harness.failed` or `harness.timed_out`.

A call of the harness's own tool reads as what it did, coloured by its
kind. Each harness's tools are its own: a name reads this way only on
a row its harness marked, so a Guilds tool never reads as a harness's
tool that shares its name, and a harness's tool never as a Guilds
tool.

| Harness | Tool | Reads | Kind |
| --- | --- | --- | --- |
| Claude Code | `Bash` | **Run** and the command's first line | execute |
| Claude Code | `Read` | **Read** and the file | read |
| Claude Code | `Write`, `Edit`, `MultiEdit` | **Write** or **Edit** and the file | write |
| Claude Code | `NotebookEdit` | its name | write |
| Claude Code | `Grep`, `Glob` | **Search lines** or **Search files** and the pattern | read |
| Claude Code | `LS` | **List** and the path | read |
| Claude Code | `WebFetch`, `WebSearch` | **Fetch** and the address, or **Search web** and the query | read |
| Claude Code | `Task` | **Delegate** and its description | execute |
| Claude Code | `TodoWrite` | **Update todos** | write |
| Codex | `command_execution` | **Run** and the command's first line | execute |
| Codex | `file_change` | **Change** and the file, or the number of files | write |
| Codex | `web_search` | **Search web** and the query | read |
| Cursor | `shell` | **Run** and the command's first line | execute |
| Cursor | `await` | **Wait** | execute |
| Cursor | `read` | **Read** and the path | read |
| Cursor | `write`, `edit`, `delete` | **Write**, **Edit**, or **Delete** and the path | write |
| Cursor | `grep`, `glob` | **Search lines** or **Search files** and the pattern | read |
| Cursor | `ls` | **List** and the path | read |
| Cursor | `todo` | **Update todos** | write |
| Cursor | `getMcpTools` | **List MCP tools** | read |
| Antigravity | `run_command` | **Run** and the command's first line | execute |
| Antigravity | `send_command_input`, `command_status` | **Send command input**, **Check command** | execute, read |
| Antigravity | `view_file` | **Read** and the file | read |
| Antigravity | `list_dir` | **List** and the directory | read |
| Antigravity | `find_by_name`, `grep_search` | **Search files** or **Search lines** and the pattern | read |
| Antigravity | `write_to_file` | **Write** and the file | write |
| Antigravity | `replace_file_content`, `multi_replace_file_content` | **Edit** and the file | write |
| Antigravity | `search_web`, `read_url_content` | **Search web** and the query, or **Fetch** and the address | read |
| Antigravity | `call_mcp_tool` | **Call** and the tool, with its server | connected |

A harness's call of a tool of an MCP server other than the Guilds
one, which the harness loaded itself, reads as connected. Claude Code
and Codex name such a tool `mcp__<server>__<tool>` and Antigravity
`mcp_<server>_<tool>`; the card names the server where the name
carries it. Cursor's rows name such a call by the tool's own name, so
it reads as its name.

Any other tool reads as its name. A write in the agent's home is not
tracked state, so it carries no **wrote** tag. Opening the call shows
its input and its output, which the platform redacted and capped as
any tool's, and its Metadata names the harness under **Called by** and
a command's exit code. A call the harness says failed, such as a
command that exited otherwise than 0 or a read of a file that is not
there, reads as a failed call of any tool does: it is coloured as
failed, counts among the flow's failed calls, and opens on its result
under the reason it failed ([Runs](runs.md#harness-turns)).

### Errors outside a flow

A run error that belongs to no run flow, such as a failure before the
first model reply, shows as a red banner at the top of the
Conversation tab. It is the latest such error, with its message and
operation ([Runs](runs.md#errors-and-logs)).

### Secret request cards

Each `secret_request` call whose result asked the operator renders a
card after its run flow. It shows the agent, the variable name, the
use, the reason, and "Written by the agent. The value reaches this
agent's commands."

The card keeps no state. It looks the name up in the organisation and
in the agent's environment, so a card in any session shows the name's
current state:

- A name the organisation lacks gets the description, prefilled from
  the request, a password field, and **Provide**. **Provide** creates
  the secret, granted to this agent. An owner or admin may pick its
  guild or the organisation instead.
- A name that exists but does not reach the agent shows who has it.
  An owner or admin gets **Grant to this agent**. Other members read
  "An org owner or admin can grant it to this agent."
- A name in the agent's environment reads **NAME is set**.

After **Provide** or **Grant to this agent**, when the run is active
and not generating, the card sends the chat message
`Secret NAME is set.` That message starts a generation with the new
variable. The value never enters the transcript. The operator
declines by replying in the chat ([Secrets](secrets.md)).

## In the app

The transcript is the body of the agent's **Chat** tab
([Runs](runs.md#in-the-app)). `?run=<run id>` opens a run's
transcript, streaming while it generates. With it, `&call=<tool call
id>` or `&seq=<n>` also opens that step, lit, and scrolls to it.
`history=true` opens the **History** drawer beside it.

**Debug in Studio** in the tab strip, shown while a run is open,
opens that run and step in Studio's **History**
([Prompt Studio](prompt-studio.md#opening-studio)).

## Reference

### Live updates

The transcript renders committed rows. Reasoning, text deltas, and
the progress lines of a running `browse` call stream over the run's SSE stream before
their row lands ([Runs](runs.md#streaming)). On reconnect the view
reloads the ordered history, then consumes new events. It also reloads
the history once when a generation ends.

### Code

- `apps/web/src/features/agent/chat/Transcript.tsx`: the tabs, the
  error banner, and one component per row kind: `UserTurn` (an
  operator message or a wake note), `AgentTurn` (a reply),
  `TranscriptMessage` (which of those a row is, or a system note),
  `TranscriptFlow` (a run flow and its secret request cards), and
  `LiveReply` (the reply streaming in, or the typing indicator)
- `apps/web/src/features/agent/chat/FlowView.tsx`: run flows, steps,
  and the toolbar
- `apps/web/src/features/agent/chat/ToolCallDetail.tsx` and
  `callDetail.ts`: an opened call's views and metadata
- `apps/web/src/features/agent/runs/runFlowModel.ts`: how rows and
  run errors group into flows, steps, and calls
- `apps/web/src/features/agent/runs/toolKinds.ts`: each tool's kind,
  level, and whether it writes tracked state, each harness's own tools
  apart from the Guilds tools
- `apps/web/src/features/agent/runs/toolFormat.ts`: a call's short
  line, its arguments, and its outcome, each harness's own tools apart
  from the Guilds tools
- `apps/web/src/features/agent/chat/ChangesPanel.tsx`: the
  **Changes** panel
- `apps/web/src/features/agent/chat/SecretRequestCard.tsx`: the
  secret request card
- `apps/web/src/features/agent/chat/SessionChrome.tsx`: the Chat
  search parameters, the open session, and the tab-strip buttons
- `packages/ui/src/components/runs/ToolCall.tsx`: the tool call card
- `packages/ui/src/components/conversation/TypingIndicator.tsx`: the
  typing dots
