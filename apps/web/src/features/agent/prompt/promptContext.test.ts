import assert from "node:assert/strict";
import { test } from "node:test";
import { promptDraftAfterSave, promptEdit } from "./promptContext";

test("a Prompt without a draft shows the saved text, unchanged", () => {
  const prompt = { path: "prompt.md", content: "Plan", version: 3 };
  assert.deepEqual(promptEdit(null, prompt), {
    saved: "Plan",
    value: "Plan",
    dirty: false,
    conflict: false,
  });
  assert.deepEqual(promptEdit(null, undefined), {
    saved: "",
    value: "",
    dirty: false,
    conflict: false,
  });
});

test("a draft started from the saved version differs without a conflict", () => {
  const prompt = { path: "prompt.md", content: "Plan", version: 3 };
  const edit = promptEdit({ text: "Plan more", base: 3 }, prompt);
  assert.equal(edit.dirty, true);
  assert.equal(edit.conflict, false);
});

test("a draft started from an older version conflicts with the one saved since", () => {
  const prompt = { path: "prompt.md", content: "Plan", version: 4 };
  assert.equal(promptEdit({ text: "Plan more", base: 3 }, prompt).conflict, true);
  assert.equal(promptEdit({ text: "Plan", base: 3 }, prompt).conflict, false);
  assert.equal(promptEdit({ text: "Plan more", base: undefined }, prompt).conflict, false);
});

test("a draft that still holds the saved text is cleared once the Prompt is saved", () => {
  const saved = { path: "prompt.md", content: "Plan", version: 4 };
  assert.equal(promptDraftAfterSave({ text: "Plan", base: 3 }, "Plan", saved), null);
  assert.equal(promptDraftAfterSave(null, "Plan", saved), null);
});

test("text typed while the Prompt saved is kept, started from the version just saved", () => {
  const saved = { path: "prompt.md", content: "Plan", version: 4 };
  const draft = promptDraftAfterSave({ text: "Plan more", base: 3 }, "Plan", saved);
  assert.deepEqual(draft, { text: "Plan more", base: 4 });
  assert.equal(promptEdit(draft, saved).conflict, false);
});
