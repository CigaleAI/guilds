import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConversationMessageRow } from "../../src/db/conversations.js";
import type { ConversationMessageMetadata } from "../../src/db/schema/index.js";
import { bindingHolds, bindNotionCard, currentRequestSeq, type NotionRequest } from "../../src/notion-access/binding.js";
import { messageSource } from "../../src/notion-writes/continuation.js";

type Payload = ConversationMessageRow["payload"];

const row = (seq: number, payload: Payload, metadata: ConversationMessageMetadata = {}): ConversationMessageRow => ({
  id: seq,
  session_id: "s_1",
  seq,
  generation: 1,
  payload,
  metadata,
  cost_usd: null,
  created_at: "2026-12-28T00:00:00.000Z",
});
const user = (seq: number, source: "ui" | "continuation" | "studio_focus") => row(seq, { role: "user", content: "go" }, { source });
const tool = (seq: number, body: object, metadata: ConversationMessageMetadata = {}) =>
  row(seq, { role: "tool", tool_call_id: "c1", content: JSON.stringify(body) }, metadata);

test("the current request is the operator's latest message, not a pin or a continuation", () => {
  assert.equal(currentRequestSeq([]), null);
  assert.equal(currentRequestSeq([user(1, "studio_focus"), user(2, "ui")]), 2);
  assert.equal(currentRequestSeq([user(1, "ui"), tool(2, {}), user(3, "continuation")]), 1);
  assert.equal(currentRequestSeq([user(1, "ui"), user(3, "continuation"), user(5, "ui")]), 5);
});

test("a message continues a request only when a card of the last turn is decided", () => {
  const write = (state: string) => tool(2, { widget: "notion_write_proposal", state });
  const access = { version: 2, status: "granted", decided_by_user_id: "u", decided_at: null } as const;
  const decided = [
    tool(2, {}, { edit_status: "applied" }),
    tool(2, {}, { access_status: "declined" }),
    tool(2, {}, { notion_access: access }),
    write("succeeded"),
    write("expired"),
  ];
  for (const card of decided) {
    assert.equal(messageSource("continuation", [user(1, "ui"), card]), "continuation");
    assert.equal(messageSource("ui", [user(1, "ui"), card]), "ui");
    assert.equal(messageSource("continuation", [user(1, "ui"), card, user(3, "continuation")]), "ui");
  }
  assert.equal(messageSource("continuation", [user(1, "ui"), write("pending")]), "ui");
  assert.equal(messageSource("continuation", [user(1, "ui"), tool(2, { result: "read" })]), "ui");
  const draft = [user(1, "ui"), tool(2, { widget: "studio_task_draft" })];
  assert.equal(messageSource("continuation", draft, new Set([2])), "continuation");
  assert.equal(messageSource("ui", draft, new Set([2])), "ui");
  assert.equal(messageSource("continuation", [...draft, user(3, "ui")], new Set([2])), "ui");
  assert.equal(messageSource("continuation", []), "ui");
});

test("a card holds only for the request, operator, organisation, session and sign-in it was made for", () => {
  const request: NotionRequest = { surface: "studio", session_id: "s_1", request_seq: 1, org_id: "o_1", requested_by_user_id: "u_1" };
  const login = { login_generation: "logingen_a" };
  const card = bindNotionCard(request, login, 4);
  assert.ok(!JSON.stringify(card).includes("logingen_a"));
  assert.equal(bindingHolds(card, request, login), true);
  assert.equal(bindingHolds(card, null, login), false);
  assert.equal(bindingHolds(card, request, { login_generation: "logingen_b" }), false);
  const others: NotionRequest[] = [
    { ...request, surface: "builder" },
    { ...request, session_id: "s_2" },
    { ...request, request_seq: 3 },
    { ...request, org_id: "o_2" },
    { ...request, requested_by_user_id: "u_2" },
  ];
  for (const other of others) {
    assert.equal(bindingHolds(card, other, login), false);
  }
});
