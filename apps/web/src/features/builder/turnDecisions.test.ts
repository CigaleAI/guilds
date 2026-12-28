import assert from "node:assert/strict";
import { test } from "node:test";
import type { StudioMessage } from "../../api/types/studio";
import { builderTurn } from "./turnDecisions";

const connection = {
  id: "conn_1",
  server: { id: "mcp_notion", slug: "notion", display_name: "Notion" },
  owner_scope: "org",
  account_hint: null,
  status: "connected",
};

function message(
  seq: number,
  payload: StudioMessage["payload"],
  metadata: StudioMessage["metadata"] = null,
): StudioMessage {
  return {
    id: seq,
    session_id: "bld_1",
    seq,
    generation: 1,
    payload,
    metadata,
    cost_usd: null,
    created_at: "2026-10-19T10:00:00Z",
  };
}

const tool = (seq: number, body: object, metadata: StudioMessage["metadata"] = null) =>
  message(seq, { role: "tool", tool_call_id: "c1", content: JSON.stringify(body) }, metadata);

const access = (seq: number, metadata: StudioMessage["metadata"] = null) =>
  tool(
    seq,
    {
      widget: "builder_connection_access",
      await_operator: true,
      title: "Grant read access to Notion",
      reason: "Check the schema.",
      connection,
    },
    metadata,
  );

const write = (seq: number, state: string) =>
  tool(seq, {
    widget: "notion_write_proposal",
    version: 1,
    await_operator: true,
    surface: "builder",
    session_id: "bld_1",
    seq,
    connection,
    write: { operation: "append", target_id: "11111111222233334444555555555555", content: "More" },
    reason: "Keep the plan.",
    state,
    decided_at: null,
    outcome: null,
  });

const question = (seq: number) =>
  tool(seq, { widget: "question", await_operator: true, title: "Which?", questions: [] });

test("the coach is answered once every login and write of its turn is decided", () => {
  const waiting = builderTurn([access(2, { access_status: "granted" }), write(3, "pending")]);
  assert.deepEqual(waiting, { key: 2, open: 1, reply: null });
  const settled = builderTurn([access(2, { access_status: "granted" }), write(3, "declined")]);
  assert.equal(settled.open, 0);
  assert.match(settled.reply ?? "", /Granted read access to Notion\. Declined the Notion write/);
});

test("a login request that expired waits on nothing and is no grant", () => {
  const expired = builderTurn([
    access(2, {
      notion_access: { version: 2, status: "expired", decided_by_user_id: null, decided_at: null },
    }),
  ]);
  assert.equal(expired.open, 0);
  assert.match(expired.reply ?? "", /The request to read Notion expired\./);
});

test("an open question of the same turn is answered by its own message", () => {
  assert.equal(builderTurn([write(2, "succeeded"), question(3)]).reply, null);
  assert.deepEqual(builderTurn([question(3)]), { key: null, open: 1, reply: null });
});

test("a turn the operator wrote after waits on nothing", () => {
  const turn = builderTurn([write(2, "pending"), message(3, { role: "user", content: "go" })]);
  assert.deepEqual(turn, { key: null, open: 0, reply: null });
});
