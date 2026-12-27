# Routines

A routine wakes an [agent](agents.md) on a schedule, with no one
posting. Each routine has a timing, a Markdown description, and a
short instruction. When it comes due, the agent gets a one-shot
[run](runs.md) that hands it the instruction.

A routine belongs to one agent. An agent may have several. The
[guild](guilds.md) has one switch that holds every routine of its
agents at once.

## When you use it

Use a routine for work that should happen on its own: a morning
digest, an hourly check of a source, a weekly clean-up. Use a random
window when the wake-ups should not look mechanical, for example a
few posts spread over the working day.

A routine can be set up four ways: the operator adds it on the
agent's **Routine** tab, asks the agent to set one up in a direct
chat or in the group chat (the agent then uses its routine tools),
or applies a [Prompt Studio](prompt-studio.md) coach's proposal to
create one ([Studio proposals](studio-proposals.md)).

Each of these ways also edits a routine's timing, description, or
instruction, pauses and resumes it, and deletes it.

## How it works

### Timing

A routine has one of two timings:

- **Cron**: a five-field expression (minute, hour, day, month,
  weekday), always in UTC. Every two wake-ups its minute and hour
  fields name in a day must be at least five minutes apart, and so
  must a day's last wake-up and the next day's first.
- **Random window**: every day between two times of day, in a chosen
  timezone, the agent wakes at random moments, up to a number of
  times a day. The timezone follows daylight saving. A window whose
  end is before its start spans midnight.

A random window plans one wake-up at a time. The first lands somewhere
in the window's first slot (the window split into as many slots as
wake-ups). After each wake-up, the next gap is roughly the time left
divided by the wake-ups left, give or take half. Gaps are never under
five minutes. When the window is spent, the plan moves to the next
day's window. The number of wake-ups is a ceiling: a day usually gets
one or two fewer.

### The ticker

Every 30 seconds the orchestrator looks for routines that are due,
not paused, and in a guild whose routines are on. For each, it starts
a run for the agent.

If the agent is busy with any other run, including a group-chat
delivery, the routine is skipped for this tick and stays due. The next
tick tries again. Nothing piles up: a due routine is one due routine,
however long it waits. A routine whose own run is still generating,
started by the ticker or by **Trigger now**, stays due the same way
until that run ends, so a run that outlasts the next wake-up is never
doubled. The routine of an agent disabled by an open
blocking issue stays due the same way until the issue is resolved
([Inbox and issues](inbox.md#blocking-issues)).

Every other outcome moves the routine on to its next planned wake-up
and records the fire as its last wake, even when no run could be
created (broken prompts, an unusable agent). So one broken agent does
not retry in a tight loop.

The ticker's run is for one occurrence: it records the wake-up time it
was due at as `scheduled_for`, and the routine moves on to its next
wake-up in the same transaction that creates the run. A restart
between the two cannot fire the occurrence again, and a second
process that fires the same occurrence is refused by a unique index
on the routine and that time, so each occurrence has at most one run.

The same tick fires the due wake-ups of runs first
([Runs](runs.md#wake-ups)). An agent a wake-up sets generating is
busy, so its due routine waits for a later tick. The guild's routine
switch holds routines only: a wake-up still fires while it is off.

### Pausing

Each routine can be paused on its own. A paused routine never fires.
Resuming plans its next wake-up from now.

The guild's routine switch controls automatic wake-ups. While it
is off, the ticker skips them all. Turning it back on plans the next
wake-up from now for each unpaused routine that is already due.
Missed wake-ups are not replayed.

A recipe apply creates its routines paused. While the apply's
checklist is open, the guild says so ([Applying recipes](applying-recipes.md)).

### Triggering now

The operator can start one extra run of a routine now, without
waiting for its wake-up. The run is the one the ticker would start:
the routine's current instruction and timing, and its last wake as
the previous run. A started run becomes the routine's last wake. Its
next planned wake-up, and a random window's count of wake-ups, stay
as they were.

**Trigger now** works while the guild's automatic wake-ups are off,
even if the next wake-up time has passed. The switch stays off.

A trigger is refused, and nothing is queued or changed, when:

- the routine itself is paused,
- automatic wake-ups are on and the routine is already due, or
- the agent is busy with another run, or disabled by an open blocking
  issue.

Two triggers at once start at most one run: the first reserves the
routine until its run ends, and the others are refused with 409 `the
routine is already running`. A run that cannot be created leaves the
routine as it was. A routine's run that the operator resumes is a
conversation: it does not reserve the routine.

### Change log

Every create, edit, pause, resume, and delete of a routine is logged:
who made it, when, and in words what changed. A change an agent makes
with its routine tools links to the run and the tool call. A change
the operator applies from a Prompt Studio proposal links to the coach
message that proposed it. A firing is not a change and is not logged.

### What the agent receives

The run opens with the agent's usual system prompt, then one
**Schedule wake-up** message. It carries the routine's id, its timing,
its instruction, and when the routine last fired. A routine that reads
new records can pass that last time as `since` to `record_list`, so
each wake-up handles only what is new ([Collections](collections.md)).
A [subscription agent](agents.md#model-source)'s routine run is one
turn of its harness, a new session, whose prompt is that message
([Runs](runs.md#harness-turns-by-how-a-run-starts)).

With Memory on, the agent may update its
[Memory](memory.md#when-the-agent-writes) before the run ends. The run
then completes and takes no further messages, unless the operator
resumes it ([Runs](runs.md#cancel-interrupt-resume)).

### Links in instructions

Each wake-up resolves embeds using the agent's current access. As in a
[Task](task.md#embeds), `![[display-path]]` inserts a note's current
text or a table's name. A note linked with `[[display-path]]` stays a
reference for the agent to read when needed. The instruction has its
own two-level, 64 KB embed limit. An inaccessible embed becomes a
marker. Exceeding the limit prevents the run from starting.

### Instances

A routine belongs to the agent, not to an instance. By default it runs
on **Any** instance: its run goes to the first eligible free
[instance](agents.md#instances); with none free, the routine stays due
for the next tick. One routine has at most one run generating, and
different routines of one agent run on different instances at once.

A routine can be pinned to one instance (`instance_id`). A pinned
routine only ever runs there: while that instance is busy its wake-up
stays due, even with another instance free, and fires once the instance
is free; **Trigger now** returns 409. A pin must name a `ready` instance
of the same agent, else the create or edit returns 422.

Removing an instance pauses the routines pinned to it, with
`paused_reason` `instance_removed` and the removed instance kept in
`paused_instance_id`. Such a routine is never resumed onto Any by
itself: a plain resume returns 409 `pick an instance or Any to resume
this routine`, and an instance added later at the same ordinal does not
take it. A resume that also sends `instance_id` (another instance, or
null for Any) resumes it and plans its next wake-up from now.

## In the app

### Routine tab

An agent's **Routine** tab lists its routines. A line says that cron
wake-ups run in UTC and random windows run in their own timezone.

- Each routine shows its timing (a cron, or a window with its span,
  count, and timezone), its description, and its state: next wake,
  paused, or held.
- Selecting one shows it in full: the timing in words, **Next wake**,
  **Last wake** (a link to that run), the number of wake-ups so far,
  when it was added, and the instruction.
- A switch on each row pauses and resumes it. A routine paused because
  its instance was removed shows "Paused: its instance was removed —
  pick an instance or Any to resume", with an instance picker and
  **Resume**.
- **Trigger now** on each row starts one extra run
  ([Triggering now](#triggering-now)). It is disabled, with the
  reason as its tooltip, while any routine's start is pending and
  while the routine itself is paused. A started run shows a notice naming the
  routine and the agent, with a link to the run. When the outcome is
  unknown, after a server error or a lost connection, the notice says to check the
  agent's run history before triggering again.
- **Edit routine** opens the routine's form filled with its timing,
  description, and instruction. Its **Instance** select (Any, or an
  instance by number) shows when the agent has more than one instance
  or the routine is pinned.
- In **Instruction**, use **Insert** to embed or reference a note,
  embed a table, or name a column. **Preview** opens links for
  inspection. You can also edit instructions from the guild's
  [prompt map](task.md#guild-prompt-map).
- **Delete routine** asks first. Past wake-ups stay in the Chat tab's
  **History**.
- **New routine** opens a form: **Timing** is **Cron** (UTC) or
  **Random window** (**From**, **To**, **Most wake-ups a day**, and a
  **Timezone** pre-filled from the operator's profile). Then
  **Description** and **Instruction**. The form previews the timing in
  words.
- With no routine yet, the tab invites the operator to add one or to
  ask the agent in chat.
- While the guild's routines are off, a banner says that the wake-ups
  are held and links to the guild's Routines tab. Routines that are
  not paused on their own show as held and can still run manually.

The Chat tab's **History** lists each routine run as a schedule
wake-up ([Runs](runs.md#in-the-app)), and its
[transcript](run-transcript.md) shows the wake-up message.

### Guild Routines tab

The guild's **Routines** tab lists every routine in the guild, grouped
by agent. Within an agent, running routines come first, soonest wake
first, then paused ones. Each agent's name opens its Routine tab.

- A switch, **Routines on** or **Routines off**, controls automatic
  wake-ups across the guild. A count beside it reads, for example, "3 active · 1
  paused", or "3 held · 1 paused" while the switch is off.
- Each routine row has its own pause switch and **Trigger now**, as
  on the agent's Routine tab.
- Routines are added, edited, and deleted from the agent's Routine tab.

While the switch is off, the guild header shows a **Routines off**
chip. The guild **Settings** tab edits the same switch
([Guilds](guilds.md)).

## Rules and limits

| Rule | Value or behaviour |
| --- | --- |
| Timing | exactly one of cron or random window |
| Cron | five fields, UTC; every two wake-ups of a day at least 5 minutes apart, the day's last and the next day's first included |
| Window times | 24-hour `HH:MM`; start and end must differ |
| Window timezone | an IANA name, such as `Europe/Paris` |
| Wake-ups a day | positive; must leave at least 5 minutes per wake-up |
| Description | non-empty Markdown, trimmed, at most 1200 characters |
| Instruction | non-empty Markdown, trimmed, at most 6000 characters |
| Ticker | every 30 seconds |
| Busy agent | skipped this tick, stays due |
| Agent disabled by a blocking issue | stays due until the issue is resolved |
| Any other outcome, a failed create included | moves to the next planned wake-up and sets the last wake |
| Guild switch | On by default. Turning it off holds automatic wake-ups. |
| Missed wake-ups | never replayed |
| Trigger now | One extra run keeps the next wake-up. A paused routine, a due automatic wake-up or a busy or disabled agent blocks the run. |
| Run | one-shot; completes after its generation |

## Reference

### Schedule row

A routine is a row of `schedules`:

| Column | Holds |
| --- | --- |
| `id` | `sch_…` |
| `agent_id` | the agent; deleting the agent deletes its schedules |
| `cron` | the 5-field UTC expression, or null |
| `wake_window` | the random window, or null; exactly one of `cron` and `wake_window` is set |
| `description` | the Markdown description |
| `instruction` | the Markdown instruction |
| `paused` | the routine's own pause |
| `instance_id` | the instance it is pinned to, or null for Any |
| `paused_reason` | `instance_removed` while its instance's removal keeps it paused, else null |
| `paused_instance_id` | the instance whose removal last paused it |
| `next_run_at` | the planned wake-up |
| `last_run_at` | the last fire, or null |
| `window_fires` | fires so far in the window that holds `next_run_at` |
| `created_at`, `updated_at` | timestamps |

The guild switch is `guilds.routines_enabled` (default true). The
ticker fires rows with `next_run_at <= now`, `paused = false`, and
`routines_enabled` on the guild.

### Random window

`wake_window` is `{ timezone, start, end, max_wakes }`, with no other
field. `start` and `end` are 24-hour `HH:MM` local times in
`timezone`. `max_wakes` must be at most the window's span divided by
5 minutes.

Wake-ups are planned one at a time
(`apps/orchestrator/src/schedules/window.ts`):

- The first wake-up of a window lands uniformly in its first slot,
  `(end - start) / max_wakes`.
- After each fire inside a window, the mean gap is the time left in
  the window divided by the wake-ups left (`max_wakes -
  window_fires`). The next gap is drawn uniformly between 0.5× and
  1.5× that mean, never under 5 minutes.
- A gap that reaches the window's end, or a spent window, moves to the
  first slot of the next window.

`window_fires` counts fires in the window that holds `next_run_at`. A
late fire outside any window does not count. Create, resume, a new
timing, and a guild re-enable start the count at 0.

### Changing a routine

A change replaces the routine's timing, description, instruction, or
pause; what it leaves out stays. A new timing on an unpaused routine,
or a resume, plans the next wake-up from now. Any other change keeps
the planned wake-up. Runs that already fired keep the instruction they
fired with.

Each write takes the actor it is made by and appends a `config_changes`
row with `target_kind` `routine` and the schedule id, in the same
transaction (`apps/orchestrator/src/schedules/changes.ts`):

| Write | `operation` | `summary` |
| --- | --- | --- |
| Create | `create` | `Created "<description>"` |
| Delete | `delete` | `Deleted "<description>"` |
| Pause or resume | `update` | `Paused "<description>"` or `Resumed "<description>"` |
| Timing, description, or instruction | `update` | `Changed the timing and instruction of "<description>"`, naming each field that moved |

An edit that changes nothing appends no row. The actor is the
operator for the Routine tab, the HTTP routes, a recipe apply, and a
Studio apply (which also records the session and coach message), and
the run with its tool call for the agent's routine tools. The columns
are in [Artifacts](artifacts.md#configuration-change-log).

### Firing

`fireDueSchedules` (`apps/orchestrator/src/generation/runs.ts`) runs
on each tick, after `fireDueWakes`
(`apps/orchestrator/src/generation/wakes.ts`,
[Wake-up rules](runs.md#wake-up-rules)). The scheduler waits `schedulerTickMs` between ticks:
30 seconds, set in `LOOP_TIMINGS`
(`apps/orchestrator/src/generation/index.ts`), with no setting in
`.env`. It skips a busy agent and
does not advance `next_run_at`, so the routine is delayed, not queued
as a second job and not skipped forever. Every other outcome, a failed
create (bad prompts, bad config) included, sets `last_run_at` to the
tick and `next_run_at` to the next planned wake-up.

A schedule-triggered run uses the composed system row, then one user
message:

```text
Schedule wake-up: {
  id, cron | window, instruction, previous_run_at
}
```

`instruction` is the saved Markdown with embeds resolved for this wake. `previous_run_at`
is the schedule's `last_run_at` at the moment it fires, null on the
first wake.

The run records the routine on `runs.schedule_id`. Its metadata
carries `instruction_hash`, the hash of the saved instruction before
expansion. Run views expose both, so a routine's runs can be listed and a
run that fired with an older instruction can be told apart.

Writing Memory is the agent's call: the run ends when the agent
finishes, whether or not it wrote ([Memory](memory.md#when-the-agent-writes)).

Schedule runs do not offer the routine tools or `secret_request`.

### Tools

Direct and group-chat runs offer seven routine tools:
`routines_create_cron`, `routines_create_window`, `routines_list`,
`routines_update`, `routines_pause`, `routines_resume`, and
`routines_delete`
([Native tools](../tools-and-connectors/native.md)). Their `schedule_`
names still work and are never offered
([Compatibility](../tools-and-connectors/native.md#routines)).

The Studio coach reads routines with `studio_list_routines` and
proposes changes with `studio_edit_routine`, whose `action` is
`create` (which can create a routine paused), `edit`, or `delete`.
A proposal writes nothing until the operator applies it
([Studio proposals](studio-proposals.md)).

### HTTP

| Route | Does | Success | Refusals |
| --- | --- | --- | --- |
| `GET /api/agents/:id/schedules` | the agent's schedules | 200 | 404 |
| `POST /api/agents/:id/schedules` | creates one from `cron` or `window`, `description`, `instruction` | 201 | 422 missing `description` or `instruction`, or an invalid timing, description, or instruction; 404 |
| `PATCH /api/agents/:id/schedules/:schedule_id` | changes any of `cron` or `window`, `description`, `instruction`, and `paused` ([Changing a routine](#changing-a-routine)) | 200 | 422 an invalid timing, description, or instruction, or a `paused` that is not a boolean; 404 |
| `DELETE /api/agents/:id/schedules/:schedule_id` | deletes one | 204 | 404 |
| `POST /api/agents/:id/schedules/:schedule_id/trigger` | starts one extra run now ([Triggering now](#triggering-now)) and returns `run_id` | 201 | 409 routine paused, automatic wake-up due, routine already running, agent busy or disabled, 404 |
| `GET /api/guilds/:id/schedules` | every schedule in the guild, with its agent | 200 | |
| `PUT /api/guilds/:id` | `routines_enabled` controls the guild's automatic wake-ups ([Guilds](guilds.md)) | 200 | |

In both bodies `description` and `instruction` are strings, `cron` a
string or null, and `window` null or an object with string
`timezone`, `start` and `end` and a number `max_wakes`. A field of
another type is 422 naming it.

A schedule item carries `id`, `agent_id`, `cron`, `window`, `label`
(the timing in words), `description`, `instruction`,
`instruction_hash`, `paused`, `next_run_at`, `last_run_at`,
`created_at`, `updated_at`, and on guild listings
`guild_routines_enabled` and the `agent`. Each change publishes
`agent.routines.changed` on the guild's stream.

### Code

- `apps/orchestrator/src/schedules/`: cron, random window, timing
  labels, instruction, and `Schedules.update`
- `apps/orchestrator/src/generation/`: the busy lock,
  `fireDueSchedules`, `deliverScheduleRun`
- `apps/orchestrator/src/toolbox/schedule.ts`: the routine tools
- `apps/web/src/features/agent/routine/`: the Routine tab
