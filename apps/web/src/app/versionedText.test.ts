import assert from "node:assert/strict";
import { test } from "node:test";
import { textDraftAfterSave, textEdit } from "./versionedText";

test("a text without a draft shows the saved text, unchanged", () => {
  const prompt = { content: "Plan", version: 3 };
  assert.deepEqual(textEdit(null, prompt), {
    saved: "Plan",
    value: "Plan",
    dirty: false,
    conflict: false,
  });
  assert.deepEqual(textEdit(null, undefined), {
    saved: "",
    value: "",
    dirty: false,
    conflict: false,
  });
});

test("a draft started from the saved version differs without a conflict", () => {
  const prompt = { content: "Plan", version: 3 };
  const edit = textEdit({ text: "Plan more", base: 3 }, prompt);
  assert.equal(edit.dirty, true);
  assert.equal(edit.conflict, false);
});

test("a draft started from an older version conflicts with the one saved since", () => {
  const prompt = { content: "Plan", version: 4 };
  assert.equal(textEdit({ text: "Plan more", base: 3 }, prompt).conflict, true);
  assert.equal(textEdit({ text: "Plan", base: 3 }, prompt).conflict, false);
  assert.equal(textEdit({ text: "Plan more", base: undefined }, prompt).conflict, false);
});

test("a draft that still holds the saved text is cleared once the text is saved", () => {
  const saved = { content: "Plan", version: 4 };
  assert.equal(textDraftAfterSave({ text: "Plan", base: 3 }, "Plan", saved), null);
  assert.equal(textDraftAfterSave(null, "Plan", saved), null);
});

test("text typed while the save ran is kept, started from the version just saved", () => {
  const saved = { content: "Plan", version: 4 };
  const draft = textDraftAfterSave({ text: "Plan more", base: 3 }, "Plan", saved);
  assert.deepEqual(draft, { text: "Plan more", base: 4 });
  assert.equal(textEdit(draft, saved).conflict, false);
});
