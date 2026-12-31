import assert from "node:assert/strict";
import { test } from "node:test";
import { answerStarted, initialAnswer } from "./openAnswer";
import { openRequest } from "./testRequests";

test("a view opened at a request that waits for the viewer starts with its answer field open", () => {
  assert.deepEqual(initialAnswer(openRequest("r1"), "u1"), { requestId: "r1", focusRequest: 0 });
});

test("a view opened at no request, or at one the viewer cannot answer, starts with no field open", () => {
  assert.equal(initialAnswer(undefined, "u1"), null);
  assert.equal(initialAnswer(openRequest("r1"), "u2"), null);
  assert.equal(initialAnswer(openRequest("r1", { state: "answered" }), "u1"), null);
});

test("asking for a request's answer field opens it, and asking again brings the focus back", () => {
  const first = answerStarted(null, "r1");
  assert.deepEqual(first, { requestId: "r1", focusRequest: 0 });
  assert.deepEqual(answerStarted(first, "r1"), { requestId: "r1", focusRequest: 1 });
  assert.deepEqual(answerStarted(first, "r2"), { requestId: "r2", focusRequest: 0 });
});
