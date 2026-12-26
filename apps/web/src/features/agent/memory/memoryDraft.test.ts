import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cleanMemoryDraft,
  conflictMemoryDraft,
  editMemoryDraft,
  memoryDraftAfterSave,
  memoryDraftBase,
  memoryDraftIsBehind,
  memoryDraftSaveInput,
  memoryDraftText,
  repinMemoryDraft,
} from "./memoryDraft";

const v1 = { content: "first", version: 1 };
const v2 = { content: "second", version: 2 };

test("a refetch while dirty keeps the draft and its pinned version", () => {
  const draft = editMemoryDraft(cleanMemoryDraft, "mine", v1);
  assert.equal(memoryDraftText(draft, v2), "mine");
  assert.deepEqual(memoryDraftBase(draft, v2), v1);
  assert.equal(memoryDraftIsBehind(draft, v2), true);
  assert.equal(memoryDraftIsBehind(draft, v1), false);
});

test("a save sends the version the draft was started from, not the latest", () => {
  const draft = editMemoryDraft(cleanMemoryDraft, "mine", v1);
  assert.deepEqual(memoryDraftSaveInput(draft, v2), { content: "mine", expected_version: 1 });
});

test("a refused save keeps the draft and marks the conflict", () => {
  const draft = conflictMemoryDraft(editMemoryDraft(cleanMemoryDraft, "mine", v1));
  assert.deepEqual(draft, { kind: "dirty", text: "mine", base: v1, conflict: true });
  assert.deepEqual(editMemoryDraft(draft, "mine!", v2), {
    kind: "dirty",
    text: "mine!",
    base: v1,
    conflict: true,
  });
});

test("overwriting after a conflict re-pins to the latest version and sends it", () => {
  const draft = conflictMemoryDraft(editMemoryDraft(cleanMemoryDraft, "mine", v1));
  const repinned = repinMemoryDraft(draft, v2);
  assert.deepEqual(repinned, { kind: "dirty", text: "mine", base: v2, conflict: false });
  assert.deepEqual(memoryDraftSaveInput(repinned, v2), { content: "mine", expected_version: 2 });
});

test("loading the latest discards the draft and shows the latest version", () => {
  const draft = cleanMemoryDraft;
  assert.equal(memoryDraftText(draft, v2), "second");
  assert.deepEqual(memoryDraftBase(draft, v2), v2);
});

test("a refetch while clean adopts the latest version", () => {
  assert.equal(memoryDraftText(cleanMemoryDraft, v1), "first");
  assert.deepEqual(memoryDraftBase(cleanMemoryDraft, v2), v2);
  assert.equal(memoryDraftIsBehind(cleanMemoryDraft, v2), false);
  assert.deepEqual(memoryDraftSaveInput(editMemoryDraft(cleanMemoryDraft, "mine", v2), v2), {
    content: "mine",
    expected_version: 2,
  });
});

test("typing the base's text back makes the draft clean", () => {
  const draft = editMemoryDraft(cleanMemoryDraft, "mine", v1);
  assert.deepEqual(editMemoryDraft(draft, "first", v2), cleanMemoryDraft);
});

test("a save clears the draft, or keeps text typed meanwhile on top of what was saved", () => {
  const draft = editMemoryDraft(cleanMemoryDraft, "mine", v1);
  const saved = { content: "mine", version: 2 };
  assert.deepEqual(memoryDraftAfterSave(draft, saved), cleanMemoryDraft);
  const typedOn = editMemoryDraft(draft, "mine and more", v1);
  assert.deepEqual(memoryDraftAfterSave(typedOn, saved), {
    kind: "dirty",
    text: "mine and more",
    base: saved,
    conflict: false,
  });
});
