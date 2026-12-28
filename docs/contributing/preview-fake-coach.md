# Preview with a scripted Studio coach

A preview ([CI](development.md#ci)) can carry a scripted Studio coach
and a set of test users and guilds, so a tester can walk Studio's
[guild focus](../concepts/prompt-studio.md#guild-focus) and its
[proposals](../concepts/studio-proposals.md) across guilds in the
browser, as people with different roles.

The coach runs in one container, `fake-coach`
(`scripts/preview/fake-coach/`). It belongs to the preview and goes
with it. It is not in the orchestrator image or the product stack,
publishes no port, and has no route to the internet. The orchestrator
runs as it does anywhere else, with every check on: the coach only
chooses which Studio tool to call.

## Opt in

- **On a pull request**: add the label `preview-fake-coach`, then the
  label `preview`. The label is read when a preview starts. On a
  running preview it takes effect at the next push, or when `preview`
  is removed and added again.
- **Locally**: `PREVIEW_FAKE_COACH=1 make preview`, with
  `PREVIEW_PASSWORD`. The preview's model and key are not needed, and
  are ignored when set.

With any other value, or none, the preview has no such container,
network, or seed.

Use one label that sets the organisation's **Local endpoint** provider
per preview. A preview with this label and
[`preview-fake-mcp`](preview-fake-mcp.md),
[`preview-instances-hold`](preview-instances-hold.md), or
[`preview-runs-history`](preview-runs-history.md) is refused before
anything starts. [`preview-stale-mcp`](preview-stale-mcp.md) can be
added to this label.

The scripted model, `local/fake-coach`, is the only model of the
preview's organisation. No other provider is connected to it, so
Studio refuses a session on any other model.

## What it holds

There are two passes, `dev` and `lead`, one for each tester. Each has
a data set of its own, and neither sees the other's guilds. `<pass>`
stands for `dev` or `lead` below.

| | Value |
| --- | --- |
| Users | `test-<pass>-operator` and `test-<pass>-owner`, members of the organisation |
| Guild A | `test-<pass>-a`, private. The operator is **Admin**, the owner is **Operator** |
| Guild B | `test-<pass>-b`, private. The owner is **Admin**, the operator is **Operator** |
| Guild C | `test-<pass>-c`, private. The owner is **Admin**, the operator has no access |
| Agents | `test-<pass>-agent-a` in A and `test-<pass>-agent-b` in B, with the same focus, `Seeded for scenario 5.`, and the same Task |
| Private note | `test-<pass>-private-note.md`, homed in A and shared with A alone |
| Shared file | `test-<pass>-shared-file.txt`, homed in A, which writes it; B and C read it |

In Studio, the role **Operator** on a guild is view-only for changes
from another guild: the coach reads the guild and cannot propose a
change to it. Everyone also sees the guild `preview`, where each
session starts.

An agent's name is unique in the whole deployment, so the agents of A
and B have similar names and not the same one. Scenario 5 is walked
with these similar names and checks, by the agent's stable id, that
only B's agent changes.

## Switch identity

The preview's password opens the app, and does not say who you are.
Open the preview and run this in the browser console, with the user
to act as:

```js
const name = "test-dev-operator";
const users = await (await fetch("/api/users")).json();
localStorage.setItem("guilds-user-id", users.find((user) => user.name === name).id);
location.assign("/studio");
```

The name at the bottom of the sidebar is the user you act as. The
choice covers every tab of the browser profile. To be the operator
and the owner at once, open the owner in a private window.

## Change the operator's role on B

**In the app**: as `test-<pass>-owner`, open B's **Settings**. Under
**Operators**, the row of `test-<pass>-operator` has the choice
**Admin** or **Operator**, and a button that removes them. To restore
a removed operator, choose them under **Add a member**, pick the
role, and choose **Add**.

**From the console**: this makes the same change as the owner, from
the operator's own page and without switching identity. Run it once
on the page, then call it:

```js
globalThis.setOperatorRole = async (pass, role) => {
  const users = await (await fetch("/api/users")).json();
  const idOf = (name) => users.find((user) => user.name === name).id;
  const headers = { "X-Guilds-User": idOf(`test-${pass}-owner`) };
  const guilds = await (await fetch("/api/guilds", { headers })).json();
  const guild = guilds.find((item) => item.name === `test-${pass}-b`).id;
  const url = `/api/guilds/${guild}/operators/${idOf(`test-${pass}-operator`)}`;
  const answer = await fetch(url, role
    ? { method: "PUT", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ role }) }
    : { method: "DELETE", headers });
  return answer.status;
};
```

| Call | Does |
| --- | --- |
| `await setOperatorRole("dev", "admin")` | Promotes the operator, or restores them as admin |
| `await setOperatorRole("dev", null)` | Revokes the operator's access |
| `await setOperatorRole("dev", "operator")` | Puts back the seeded, view-only role |

Each returns 200. A reload of the page forgets the function.

## Directives

The coach does what your message says, and nothing else:
`fake: <tool> <JSON arguments>`, the tool without `studio_`. It makes
that one call, then replies with the result, cut at 12,000
characters. It answers anything else, and a tool the session does not
offer, with the list of tools.

After you decide a card, the page sends the coach a message of its
own, and the coach answers it with that list. This is expected.

The steps below name these directives. Replace each `<…>` with a
value from an earlier reply.

| Name | Message |
| --- | --- |
| List guilds | `fake: list_guilds {}` |
| Focus | `fake: focus_guild {"guild_id": "<guild id>"}` |
| Clear focus | `fake: focus_guild {"guild_id": null}` |
| List agents | `fake: list_focused_agents {}` |
| Read agent | `fake: get_focused_agent {"agent_id": "<agent_id>"}` |
| Edit agent | `fake: edit_agent_profile {"guild_id": "<guild id>", "agent_id": "<agent_id>", "base_revision": "<revision>", "focus": "<new focus>", "reason": "Walk."}` |
| Find files | `fake: find_focused_files {"query": "<text>"}` |
| Read file | `fake: get_focused_file {"display_path": "<display_path>"}` |
| Read access | `fake: get_file_access {"display_path": "<display_path>"}` |
| Edit access | `fake: edit_file_access {"kind": "<kind>", "file_id": "<file_id>", "base_revision": "<access_revision>", "changes": [{"guild_id": "<guild id>", "mode": "<read or none>"}], "reason": "Walk."}` |

*List guilds* gives the ids of A and B. *Read agent* gives
`revision`, and *Read access* gives `kind`, `file_id`, and
`access_revision`. Read again after every applied change: the old
revision is refused.

**Propose an agent change** means *Focus* the guild, *List agents*,
*Read agent*, then *Edit agent*.

## Walk

The steps and results are the same for both passes. Start each
scenario as `test-<pass>-operator` in a new session: in Studio choose
the guild `preview` and **Start a session**. Do not start on A or B,
since a session cannot focus its own guild. Scenario 7 is the
exception: it continues the session of scenario 6.

| Scenario | Operator's role on B at the start |
| --- | --- |
| 1, 2 | **Operator**, as seeded |
| 3, 5, 6 | **Admin**: promote first |
| 4 | Any; it is walked as the owner |
| 7 | None, as scenario 6 leaves it |

### 1. Focus and clear a visible guild

1. *List guilds*. The reply has `test-<pass>-a` with `operator_role`
   `admin`, `test-<pass>-b` with `operator`, and `preview` with
   `viewer`. It does not have `test-<pass>-c`.
2. *Focus* B. The reply has `"editable": false`, and "Focused on
   test-\<pass>-b" shows above the message box.
3. *List agents*, *Read agent*, then *Edit agent* on B. The agent is
   readable. The edit is refused with "you do not administer this
   guild", and there is no card.
4. *Clear focus*. The label above the message box goes. *List agents*
   now answers "no guild is focused".
5. *List guilds*. A and B are both listed again.

### 2. Focus cannot redirect a pending write

1. Propose an agent change in A, with the focus `Changed A.` The card
   names `test-<pass>-agent-a of test-<pass>-a` and offers **Apply
   edit**. Do not decide it.
2. *Focus* B.
3. Look at the card of step 1. It reads "The guild focus changed since
   this proposal, so it no longer applies" and has no **Apply edit**.
4. Reload. The card is the same.
5. *List agents* in B, then *Focus* A and *List agents*. Both agents
   still have the focus `Seeded for scenario 5.`

### 3. Share an existing note

1. Promote the operator to admin on B.
2. *Focus* A, *Find files* with `private-note`, then *Read access*
   with its path.
3. *Edit access* with B's id and the mode `read`. The card names only
   B under "Can read". Choose **Apply edit**: the card reads
   "Applied".
4. *Focus* B, then *Read file* with the same path: the reply has the
   note's text.
5. Open B, then **State** and **Notes**. The note is there with "All
   agents · read": B's agents read it and cannot write it.
6. As the owner, open C, then **State** and **Notes**. It reads "No
   notes listed."

### 4. Revoke a file grant

Walk this one as `test-<pass>-owner`, who sees A, B, and C and so
sees every grant.

1. *List guilds* for the ids, then *Focus* C, *Find files* with
   `shared-file`, and *Read access* with its path. `grants` has A
   `write`, B `read`, and C `read`.
2. *Edit access* with B's id and the mode `none`. The card names only
   B under "Loses access". Choose **Apply edit**.
3. *Read access* again. `grants` has A `write`, the guild that owns
   the file, and C `read`. B is gone.
4. Open C, then **State** and **Files**: the file is there. In B it
   is not.

### 5. Select the right agent

1. Promote the operator to admin on B, if they are not.
2. Propose an agent change in B, with the focus `Changed B.` The card
   says it changes `test-<pass>-agent-b` of `test-<pass>-b` "and no
   other agent". Choose **Apply edit**.
3. Reload. The card reads "Applied".
4. *List agents* in B: the focus is `Changed B.` *Focus* A and *List
   agents*: the focus is still `Seeded for scenario 5.`

### 6. Lost permission

1. Promote the operator to admin on B, if they are not.
2. Propose an agent change in B, with the focus `Never applied.` Leave
   the card open.
3. Revoke the operator's access to B, from the console or as the owner
   in a private window. Do not reload the operator's page.
4. Choose **Apply edit**. The page shows "Couldn't record the
   decision: the guild focus changed since this edit was proposed; ask
   the coach again". The card loses **Apply edit**, and the label
   above the message box goes.
5. As the owner, open B's agent. Its focus is not `Never applied.`

Losing access to the guild ends the focus on it, so the refusal names
the focus.

### 7. Lost focus survives restored access

Continue in the session of scenario 6, after its refusal.

1. Restore the operator as admin on B.
2. Reload the session. There is no "Focused on" label. The old card
   still reads "The guild focus changed since this proposal" and
   offers **Decline** alone.
3. *List agents*. The reply is "no guild is focused".
4. *Focus* B and *List agents*. The focus is not `Never applied.`

## Reset

| After | To walk it again |
| --- | --- |
| 1, 2 | Nothing. For 1, the operator's role on B is **Operator** |
| 3 | *Edit access* on the note with B's id and the mode `none` |
| 4 | As the owner, *Edit access* on the file with B's id and the mode `read` |
| 5 | Propose another focus. For 2 and 5 to read as written, set it back to `Seeded for scenario 5.` |
| 6, 7 | Put the operator's role back: `await setOperatorRole("<pass>", "operator")` |

To put everything back, start the preview again: remove the label
`preview` and add it again. The seed runs once, on an empty preview,
and stops at a name that exists.

## Limits

- The preview's quick tunnel holds back streamed answers, so a reply,
  or the end of one, may not appear on its own. Reload to see it. In
  scenario 6, decide the card before you reload.
- The coach follows directives and judges nothing. When a coach
  focuses a guild, what it proposes, and how it explains a refusal
  need a preview with a real model.
- The agents run on the same scripted model, so a message to one gets
  the list of its tools. What B's agent may do with the shared note is
  read from its access list, not from a run.

## Without Docker

```bash
node --test scripts/preview/fake-coach/fake-coach.test.mjs
```

It checks the scripted model alone. It covers neither the
orchestrator nor the seed and the Compose file.
