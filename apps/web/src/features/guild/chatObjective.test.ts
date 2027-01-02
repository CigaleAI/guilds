import assert from "node:assert/strict";
import { test } from "node:test";
import { linkedObjective, mentionText, objectiveOfPost } from "./chatObjective";

test("a message takes the objective the operator chose, and without a choice the one of the message it answers", () => {
  const replied = { objective_id: "o1" };
  assert.deepEqual(linkedObjective(undefined, null), { id: null, inherited: false });
  assert.deepEqual(linkedObjective(undefined, { objective_id: null }), { id: null, inherited: false });
  assert.deepEqual(linkedObjective(undefined, replied), { id: "o1", inherited: true });
  assert.deepEqual(linkedObjective("o2", replied), { id: "o2", inherited: false });
  assert.deepEqual(linkedObjective(null, replied), { id: null, inherited: false });
});

test("a post names its objective only when the operator chose, none included", () => {
  assert.deepEqual(objectiveOfPost(undefined), {});
  assert.deepEqual(objectiveOfPost("o1"), { objective_id: "o1" });
  assert.deepEqual(objectiveOfPost(null), { objective_id: null });
});

test("a composer opened with an objective mentions it by title once the title is known", () => {
  const titles = new Map([["o1", "Ship the export"]]);
  assert.equal(mentionText(titles, "o1"), "#Ship the export ");
  assert.equal(mentionText(titles, "o2"), "");
  assert.equal(mentionText(titles, undefined), "");
});
