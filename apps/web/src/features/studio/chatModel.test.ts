import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ConversationMessageMetadata,
  StudioFocus,
  StudioMessage,
} from "../../api/types/studio";
import {
  applyLabel,
  batchReply,
  connectionLabel,
  acceptedDecision,
  declinedDecision,
  draftDecision,
  editTargetLabel,
  focusOf,
  widgetOf,
} from "./chatModel";

function message(
  seq: number,
  payload: StudioMessage["payload"],
  metadata: ConversationMessageMetadata | null = null,
): StudioMessage {
  return {
    id: seq,
    session_id: "stu_1",
    seq,
    generation: 2,
    payload,
    metadata,
    cost_usd: null,
    created_at: "2026-09-26T10:00:00Z",
  };
}

test("edit and access requests are read from tool results", () => {
  const edit = message(4, {
    role: "tool",
    tool_call_id: "c1",
    content: JSON.stringify({
      widget: "studio_edit_request",
      title: "Tidy memory",
      edit: { kind: "memory", target: { agent_id: "a_1", agent_name: "wallet" } },
    }),
  });
  const read = widgetOf(edit);
  assert.deepEqual(read, {
    kind: "edit",
    title: "Tidy memory",
    edit: { kind: "memory", target: { agent_id: "a_1", agent_name: "wallet" } },
  });
  assert.ok(read?.kind === "edit");
  assert.equal(editTargetLabel(read.edit), "wallet · Memory");
  assert.equal(
    editTargetLabel({ kind: "guild", target: { guild_name: "degen" }, fields: ["about"] }),
    "degen · about",
  );
  assert.equal(
    editTargetLabel({
      kind: "collection",
      action: "create",
      target: { collection_id: null, name: "leads" },
    }),
    "leads · table",
  );
  assert.equal(
    editTargetLabel({ kind: "access", target: { agent_id: "a_1", agent_name: "wallet" } }),
    "wallet · access",
  );
  assert.equal(
    editTargetLabel({
      kind: "routine",
      action: "create",
      target: {
        agent_id: "a_1",
        agent_name: "wallet",
        schedule_id: null,
        description: "Daily sweep",
      },
    }),
    "wallet · Daily sweep",
  );
  assert.equal(editTargetLabel({ kind: "routine", target: { agent_id: "a_1" } }), "a_1 · routine");
  const access = message(5, {
    role: "tool",
    tool_call_id: "c1",
    content: JSON.stringify({
      widget: "studio_connection_access",
      connection: { id: "conn_1", server: { id: "mcp_x", slug: "x", display_name: "X" } },
    }),
  });
  const login = widgetOf(access);
  assert.ok(login?.kind === "access");
  assert.equal(connectionLabel(login.connection), "X");
  assert.equal(
    widgetOf(message(6, { role: "tool", tool_call_id: "c1", content: '{"rows":[]}' })),
    null,
  );
  assert.equal(widgetOf(message(7, { role: "assistant", content: "hi" })), null);
});

test("a focused message names what it was pinned to", () => {
  const focus: StudioFocus = {
    kind: "run",
    agent_id: "a_1",
    agent_name: "wallet",
    label: "Group run",
    run_id: "r_1",
    seq: null,
    call_id: null,
    tool_name: null,
    revision_id: null,
    version_index: null,
    schedule_id: null,
    display_path: null,
    change_id: null,
    issue_id: null,
  };
  assert.deepEqual(
    focusOf(message(1, { role: "user", content: "" }, { source: "studio_focus", focus })),
    focus,
  );
  assert.equal(focusOf(message(2, { role: "user", content: "" }, { source: "ui" })), null);
});

test("a turn's requests are answered by one reply once each is decided", () => {
  const memory = {
    kind: "edit" as const,
    edit: { kind: "memory" as const, target: { agent_name: "wallet" } },
  };
  const note = {
    kind: "edit" as const,
    edit: { kind: "note" as const, target: { title: "Playbook" } },
  };
  const login = { kind: "access" as const, connection: { server: { display_name: "X" } } };
  assert.equal(batchReply([]), null);
  assert.equal(batchReply([acceptedDecision(memory), null]), null);
  assert.equal(
    batchReply([acceptedDecision(memory), acceptedDecision(note)]),
    "Applied the edit to wallet · Memory. Applied the edit to Playbook. Continue.",
  );
  assert.equal(
    batchReply([acceptedDecision(memory), declinedDecision(note), acceptedDecision(login)]),
    "Applied the edit to wallet · Memory. Declined the edit to Playbook. Granted read access to X. Continue without what I declined.",
  );
  assert.equal(
    batchReply([declinedDecision(login)]),
    "Declined read access to X. Continue without it.",
  );
});

test("the apply button names what a create or delete makes", () => {
  assert.equal(applyLabel({ kind: "note", action: "create" }), "Create note");
  assert.equal(applyLabel({ kind: "note", action: "delete" }), "Delete note");
  assert.equal(applyLabel({ kind: "collection", action: "create" }), "Create table");
  assert.equal(applyLabel({ kind: "collection", action: "delete" }), "Delete table");
  assert.equal(applyLabel({ kind: "note" }), "Apply edit");
  assert.equal(applyLabel({ kind: "access" }), "Apply edit");
  assert.equal(applyLabel({ kind: "routine", action: "create" }), "Create routine");
  assert.equal(applyLabel({ kind: "routine", action: "delete" }), "Delete routine");
  assert.equal(applyLabel({ kind: "routine", action: "edit" }), "Apply edit");
});

test("a Task draft is read from its tool result and answered in the coach's words", () => {
  const draft = widgetOf(
    message(6, {
      role: "tool",
      tool_call_id: "c1",
      content: JSON.stringify({
        widget: "studio_task_draft",
        agent: { id: "a_1", name: "wallet" },
        draft_id: "std_1",
        rationale: "No stop rule.",
      }),
    }),
  );
  assert.deepEqual(draft, {
    kind: "draft",
    agent: { id: "a_1", name: "wallet" },
    draft_id: "std_1",
    rationale: "No stop rule.",
  });
  assert.ok(draft?.kind === "draft");
  assert.deepEqual(draftDecision(draft, "published"), {
    accepted: true,
    line: "Published the draft for wallet.",
  });
  assert.deepEqual(draftDecision(draft, "edited"), {
    accepted: true,
    line: "Edited and published the draft for wallet.",
  });
  assert.deepEqual(draftDecision(draft, "discarded"), {
    accepted: false,
    line: "Discarded the draft for wallet.",
  });
  assert.equal(
    widgetOf(
      message(7, {
        role: "tool",
        tool_call_id: "c1",
        content: JSON.stringify({ widget: "studio_task_draft", agent: { id: "a_1" } }),
      }),
    ),
    null,
  );
  assert.deepEqual(
    widgetOf(
      message(8, {
        role: "tool",
        tool_call_id: "c1",
        content: JSON.stringify({
          widget: "studio_task_draft",
          agent: { id: "a_1" },
          draft_id: "d",
        }),
      }),
    ),
    { kind: "draft", agent: { id: "a_1", name: "a_1" }, draft_id: "d" },
  );
});

test("a cross-guild edit names the shared file, or the agent with its guild and fields", () => {
  assert.equal(
    editTargetLabel({ kind: "file_access", target: { display_path: "org/o/notes/rules.md" } }),
    "rules.md · sharing",
  );
  assert.equal(
    editTargetLabel({
      kind: "agent_profile",
      target: { agent_name: "scout", guild_name: "growth" },
      fields: ["name", "task"],
    }),
    "scout of growth · name + task",
  );
});
