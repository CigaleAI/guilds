import assert from "node:assert/strict";
import { test } from "node:test";
import type { NotionWriteProposal, NotionWriteState } from "../../api/types/notionWrites";
import { notionWriteLabel, notionWriteStanding, notionWriteStatus } from "./notionWriteModel";

const TARGET = "11111111-2222-3333-4444-555555555555";

function proposal(
  state: NotionWriteState,
  overrides: Partial<NotionWriteProposal> = {},
): NotionWriteProposal {
  return {
    widget: "notion_write_proposal",
    version: 1,
    await_operator: true,
    surface: "studio",
    session_id: "stu_1",
    seq: 4,
    connection: {
      id: "conn_1",
      server: { id: "mcp_notion", slug: "notion", display_name: "Notion" },
      owner_scope: "org",
      account_hint: "Acme",
      status: "connected",
    },
    write: { operation: "create_page", target_id: TARGET, title: "Plan", content: "# Plan" },
    reason: "Keep the plan.",
    state,
    decided_at: null,
    outcome: null,
    ...overrides,
  };
}

test("a write has no outcome until it ended", () => {
  assert.deepEqual(notionWriteStanding("pending"), { state: "open", outcome: null });
  assert.deepEqual(notionWriteStanding("approved_sending"), { state: "sending", outcome: null });
  assert.equal(notionWriteStatus("pending"), null);
});

test("a write that happened or may have counts as accepted; any other end does not", () => {
  const ends = [
    ["succeeded", true],
    ["uncertain", true],
    ["failed", false],
    ["declined", false],
    ["expired", false],
  ] as const;
  for (const [state, accepted] of ends) {
    assert.deepEqual(
      notionWriteStanding(state),
      { state: "decided", outcome: { accepted } },
      state,
    );
  }
});

test("a write is named by what it does", () => {
  assert.equal(notionWriteLabel(proposal("pending")), "Create a Notion page · Plan");
  const append = proposal("pending", {
    write: { operation: "append", target_id: TARGET, content: "x" },
  });
  assert.equal(notionWriteLabel(append), "Append to a Notion page");
});
