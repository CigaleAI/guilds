import assert from "node:assert/strict";
import { test } from "node:test";
import type { GuildOperator } from "../../api/types/guilds";
import {
  assignableOperators,
  awaitsAnswerFrom,
  bannerLead,
  clearedQuestions,
  nextSelection,
  questionPreview,
  requestStanding,
  requestsAwaiting,
  selectedRequest,
  standingLabel,
} from "./requests";
import { openRequest } from "./testRequests";

test("a request waits for the operator it is addressed to, while it is open and still theirs", () => {
  assert.equal(awaitsAnswerFrom(openRequest("r1"), "u1"), true);
  assert.equal(awaitsAnswerFrom(openRequest("r1"), "u2"), false);
  assert.equal(awaitsAnswerFrom(openRequest("r1", { needs_assignment: true }), "u1"), false);
  assert.equal(awaitsAnswerFrom(openRequest("r1", { state: "answered" }), "u1"), false);
  assert.equal(awaitsAnswerFrom(openRequest("r1", { state: "withdrawn" }), "u1"), false);
});

test("the banner's requests are those of the guild that wait for the viewer, in the order given", () => {
  const requests = [
    openRequest("r1"),
    openRequest("r2", { guild_id: "guild_2" }),
    openRequest("r3", { recipient_user_id: "u2" }),
    openRequest("r4", { needs_assignment: true }),
    openRequest("r5"),
  ];
  assert.deepEqual(
    requestsAwaiting(requests, "guild_1", "u1").map((request) => request.id),
    ["r1", "r5"],
  );
  assert.deepEqual(requestsAwaiting(requests, "guild_3", "u1"), []);
});

test("the banner starts with the oldest request and keeps the chosen one as others arrive", () => {
  const requests = [openRequest("r1"), openRequest("r2"), openRequest("r3")];
  assert.equal(selectedRequest(requests, null)?.id, "r1");
  assert.equal(selectedRequest(requests, { id: "r2", index: 1 })?.id, "r2");
  assert.equal(
    selectedRequest([openRequest("r0"), ...requests], { id: "r2", index: 1 })?.id,
    "r2",
    "the chosen request, wherever it now sits",
  );
  assert.equal(selectedRequest([], null), undefined);
});

test("when the chosen request closes the banner shows the one that took its place, or the last", () => {
  const remaining = [openRequest("r1"), openRequest("r3")];
  assert.equal(selectedRequest(remaining, { id: "r2", index: 1 })?.id, "r3");
  assert.equal(selectedRequest(remaining, { id: "r4", index: 3 })?.id, "r3");
  assert.equal(selectedRequest([], { id: "r2", index: 1 }), undefined);
});

test("Next request moves through the list and returns to the first after the last", () => {
  const requests = [openRequest("r1"), openRequest("r2"), openRequest("r3")];
  assert.deepEqual(nextSelection(requests, "r1"), { id: "r2", index: 1 });
  assert.deepEqual(nextSelection(requests, "r3"), { id: "r1", index: 0 });
  assert.deepEqual(nextSelection(requests, "gone"), { id: "r1", index: 0 });
  assert.equal(nextSelection([], "r1"), null);
});

test("a question's preview is its text on one line", () => {
  assert.equal(questionPreview("  Which source?\n\n- the filing\n- the call  "), "Which source? - the filing - the call");
});

test("a request reads by who it waits on, or by how it ended", () => {
  assert.deepEqual(requestStanding(openRequest("r1"), "u1"), { kind: "awaiting-you" });
  assert.deepEqual(requestStanding(openRequest("r1"), "u2"), { kind: "awaiting", operator: "Ada" });
  assert.deepEqual(requestStanding(openRequest("r1", { needs_assignment: true }), "u1"), {
    kind: "needs-assignment",
  });
  assert.deepEqual(
    requestStanding(openRequest("r1", { state: "answered", closed_by_name: "Ada" }), "u2"),
    { kind: "answered", by: "Ada" },
  );
  assert.deepEqual(requestStanding(openRequest("r1", { state: "withdrawn" }), "u1"), {
    kind: "withdrawn",
    by: null,
  });
});

test("each standing has its words", () => {
  assert.equal(standingLabel({ kind: "awaiting-you" }), "Awaiting your answer");
  assert.equal(standingLabel({ kind: "awaiting", operator: "Ada" }), "Awaiting Ada");
  assert.equal(standingLabel({ kind: "needs-assignment" }), "Needs assignment");
  assert.equal(standingLabel({ kind: "answered", by: "Ada" }), "Answered by Ada");
  assert.equal(standingLabel({ kind: "answered", by: null }), "Answered");
  assert.equal(standingLabel({ kind: "withdrawn", by: "Grace" }), "Withdrawn by Grace");
  assert.equal(standingLabel({ kind: "withdrawn", by: null }), "Withdrawn");
});

test("the log shows from saved text the open requests whose question the chat no longer holds", () => {
  const requests = [
    openRequest("r1"),
    openRequest("r2", { question_in_chat: false }),
    openRequest("r3", { question_in_chat: false, state: "withdrawn" }),
  ];
  assert.deepEqual(
    clearedQuestions(requests).map((request) => request.id),
    ["r2"],
  );
});

test("an admin assigns a request to any operator but the one it waits on", () => {
  const operators: GuildOperator[] = [
    { user_id: "u1", name: "Ada", role: "admin" },
    { user_id: "u2", name: "Grace", role: "operator" },
  ];
  assert.deepEqual(
    assignableOperators(openRequest("r1"), operators).map((operator) => operator.name),
    ["Grace"],
  );
  assert.deepEqual(
    assignableOperators(openRequest("r1", { needs_assignment: true }), operators).map(
      (operator) => operator.name,
    ),
    ["Ada", "Grace"],
    "a request that needs assignment waits on no one",
  );
});

test("the banner says that one request waits, or how many do", () => {
  assert.equal(bannerLead(1), "Awaiting your answer");
  assert.equal(bannerLead(3), "3 awaiting your answer");
});
