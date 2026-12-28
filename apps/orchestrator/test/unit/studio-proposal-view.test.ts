import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConversationMessageRow } from "../../src/db/conversations.js";
import {
  awaitOperator,
  offeredAccessEdit,
  projectOpenAccessProposals,
  type AccessChange,
  type StudioEdit,
} from "../../src/studio/edit-request.js";

// The names an open access proposal shows for the native tools it changes, whichever names it is stored with.

const BOUND = { base_hash: "base", proposed_hash: "proposed", lines: { added: 1, removed: 1 } };

function nativeChange(name: string): AccessChange {
  return { kind: "native_tool", id: name, label: name, setting: "on" };
}

function accessEdit(changes: AccessChange[]): StudioEdit {
  return {
    kind: "access",
    target: { agent_id: "a_1", agent_name: "archivist" },
    ...BOUND,
    effects: [],
    changes,
    widens: false,
  };
}

function message(
  payload: ConversationMessageRow["payload"],
  metadata: ConversationMessageRow["metadata"] = {},
): ConversationMessageRow {
  return {
    id: 1,
    session_id: "s_1",
    seq: 1,
    generation: 1,
    payload,
    metadata,
    cost_usd: null,
    created_at: "2026-12-01T00:00:00Z",
  };
}

/** The tool message that holds `edit`, spaced so that a rewritten content differs from it. */
function proposal(edit: StudioEdit, metadata: ConversationMessageRow["metadata"] = {}): ConversationMessageRow {
  const content = JSON.stringify({ tool_message_seq: 1, ...awaitOperator("Change access", "It needs it.", edit) }, null, 1);
  return message({ role: "tool", tool_call_id: "call_1", content }, metadata);
}

test("an_open_proposal_shows_routine_tools_by_their_offered_names", () => {
  const stored = proposal(accessEdit([nativeChange("schedule_delete"), nativeChange("schedule_pause")]));
  const before = structuredClone(stored);
  const expected = {
    tool_message_seq: 1,
    ...awaitOperator("Change access", "It needs it.", accessEdit([nativeChange("routines_delete"), nativeChange("routines_pause")])),
  };
  assert.deepEqual(projectOpenAccessProposals([stored]), [
    { ...stored, payload: { role: "tool", tool_call_id: "call_1", content: JSON.stringify(expected) } },
  ]);
  assert.deepEqual(stored, before, "the stored row is not mutated");
});

test("an_open_proposal_renames_its_routine_tools_and_keeps_its_other_changes", () => {
  const others: AccessChange[] = [
    nativeChange("note_delete"),
    { kind: "mcp", id: "schedule_delete", label: "schedule_delete", setting: "off" },
    { kind: "mcp_tool", id: "schedule_pause", label: "schedule_pause", setting: "inherit" },
  ];
  assert.deepEqual(
    offeredAccessEdit(accessEdit([...others, nativeChange("schedule_delete")])),
    accessEdit([...others, nativeChange("routines_delete")]),
  );
});

const untouched: Array<[string, ConversationMessageRow]> = [
  ["an_open_proposal_with_offered_names", proposal(accessEdit([nativeChange("routines_delete")]))],
  ["an_open_proposal_of_another_native_tool", proposal(accessEdit([nativeChange("note_delete")]))],
  ["an_applied_proposal", proposal(accessEdit([nativeChange("schedule_delete")]), { edit_status: "applied" })],
  ["a_declined_proposal", proposal(accessEdit([nativeChange("schedule_delete")]), { edit_status: "declined" })],
  [
    "an_open_proposal_of_connection_changes",
    proposal(
      accessEdit([
        { kind: "mcp", id: "srv_1", label: "Notion", setting: "off" },
        { kind: "mcp_tool", id: "notion_search", label: "notion_search", setting: "off" },
      ]),
    ),
  ],
  [
    "an_open_proposal_of_another_kind",
    proposal({
      kind: "routine",
      action: "delete",
      target: { agent_id: "a_1", agent_name: "archivist", schedule_id: "schedule_delete", description: "schedule_delete" },
      ...BOUND,
      effects: [],
    }),
  ],
  ["a_tool_result_that_is_no_proposal", message({ role: "tool", tool_call_id: "call_1", content: "schedule_delete" })],
  ["a_user_message", message({ role: "user", content: "Turn on schedule_delete" })],
  [
    "an_assistant_message",
    message({
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "studio_edit_access", arguments: '{"native_tools":{"schedule_delete":"on"}}' } },
      ],
    }),
  ],
];

for (const [named, stored] of untouched) {
  test(`${named}_is_unchanged`, () => {
    assert.deepEqual(projectOpenAccessProposals([stored]), [stored]);
  });
}
