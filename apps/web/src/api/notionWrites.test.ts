import assert from "node:assert/strict";
import { test } from "node:test";
import { coachPollMs } from "./queries/coachPoll";
import { isBuilderWidget, parseStudioWidget } from "./wire";

const connection = {
  id: "conn_1",
  server: { id: "mcp_notion", slug: "notion", display_name: "Notion" },
  owner_scope: "org",
  account_hint: null,
  status: "connected",
};

const proposal = {
  widget: "notion_write_proposal",
  version: 2,
  await_operator: true,
  surface: "studio",
  session_id: "stu_1",
  seq: 4,
  connection,
  write: { operation: "append", target_id: "11111111222233334444555555555555", content: "More" },
  reason: "Keep the plan.",
  state: "pending",
  decided_at: null,
  outcome: null,
};

test("a whole Notion write proposal is read from a Studio and a Builder result", () => {
  const widget = parseStudioWidget(JSON.stringify({ tool_message_seq: 4, ...proposal }));
  assert.equal(widget?.kind, "notion_write");
  assert.equal(isBuilderWidget({ ...proposal, surface: "builder" }), true);
  assert.equal(isBuilderWidget({ ...proposal, version: 1, state: "expired" }), true);
});

test("a proposal the operator could not review whole is not read as one", () => {
  const partial = [
    { ...proposal, version: 3 },
    { ...proposal, state: "granted" },
    { ...proposal, write: { operation: "delete", target_id: "x", content: "" } },
    { ...proposal, write: { operation: "create_page", target_id: "x", content: "no title" } },
    { ...proposal, connection: { id: "conn_1" } },
  ];
  for (const body of partial) {
    assert.equal(parseStudioWidget(JSON.stringify(body)), null);
    assert.equal(isBuilderWidget(body), false);
  }
});

test("a Builder read request needs its login and reason", () => {
  const request = {
    widget: "builder_connection_access",
    await_operator: true,
    title: "Grant read access to Notion",
    reason: "Check the schema.",
    connection,
  };
  assert.equal(isBuilderWidget(request), true);
  assert.equal(isBuilderWidget({ ...request, version: 2 }), true);
  assert.equal(isBuilderWidget({ ...request, version: "2" }), false);
  assert.equal(isBuilderWidget({ ...request, connection: {} }), false);
});

test("a conversation is re-read while a sent write waits on Notion", () => {
  const holding = (state: string) => [
    {
      payload: {
        role: "tool" as const,
        tool_call_id: "c1",
        content: JSON.stringify({ ...proposal, state }),
      },
    },
  ];
  assert.equal(coachPollMs(holding("succeeded"), false), false);
  assert.notEqual(coachPollMs(holding("approved_sending"), false), false);
  assert.notEqual(coachPollMs([], true), false);
});
