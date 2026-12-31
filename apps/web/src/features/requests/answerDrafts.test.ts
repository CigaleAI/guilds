import assert from "node:assert/strict";
import { test } from "node:test";
import { answerDraft, setAnswerDraft } from "./answerDrafts";

test("each request keeps its own answer draft, and an empty text drops it", () => {
  assert.equal(answerDraft("req_1"), "");
  setAnswerDraft("req_1", "Use the filing");
  setAnswerDraft("req_2", "Wait for the call");
  assert.equal(answerDraft("req_1"), "Use the filing");
  assert.equal(answerDraft("req_2"), "Wait for the call");
  setAnswerDraft("req_1", "");
  assert.equal(answerDraft("req_1"), "");
  assert.equal(answerDraft("req_2"), "Wait for the call");
  setAnswerDraft("req_2", "");
});
