import assert from "node:assert/strict";
import { test } from "node:test";
import {
  completionQueryAt,
  matchesReference,
  matchingFiles,
  mentionQueryAt,
  referenceQueryAt,
} from "./composerQueries";

test("a tag is completed right after its @, at the start or after a non-name character", () => {
  assert.deepEqual(mentionQueryAt("@sc", 3), { kind: "mention", start: 0, end: 3, text: "sc" });
  assert.deepEqual(mentionQueryAt("hi @", 4), { kind: "mention", start: 3, end: 4, text: "" });
  assert.equal(mentionQueryAt("mail@sc", 7), null);
  assert.equal(mentionQueryAt("@scout done", 11), null);
});

test("a reference is completed after its #, spaces included, up to the caret", () => {
  assert.deepEqual(referenceQueryAt("#", 1), { kind: "reference", start: 0, end: 1, text: "" });
  assert.deepEqual(referenceQueryAt("see #Ship the", 13), {
    kind: "reference",
    start: 4,
    end: 13,
    text: "Ship the",
  });
  assert.deepEqual(referenceQueryAt("see #Ship the export", 9), {
    kind: "reference",
    start: 4,
    end: 9,
    text: "Ship",
  });
});

test("a heading, a sign inside a word, and a sign on an earlier line complete nothing", () => {
  assert.equal(referenceQueryAt("# Plan", 6), null);
  assert.equal(referenceQueryAt("issue#4", 7), null);
  assert.equal(referenceQueryAt("#Ship\nnext", 10), null);
  assert.equal(referenceQueryAt("#a #", 3)?.text, "a ");
  assert.equal(referenceQueryAt("#a #b", 5)?.text, "b");
});

test("a label is offered when it holds what is typed, whatever its case", () => {
  assert.equal(matchesReference("Ship the export", "the EX"), true);
  assert.equal(matchesReference("Ship the export", ""), true);
  assert.equal(matchesReference("Ship the export", "import"), false);
});

test("a composer completes only what it is given", () => {
  const both = { mentions: true, references: true };
  assert.equal(completionQueryAt("@sc", 3, both)?.kind, "mention");
  assert.equal(completionQueryAt("#Sh", 3, both)?.kind, "reference");
  assert.equal(completionQueryAt("#Sh", 3, { mentions: true, references: false }), null);
  assert.equal(completionQueryAt("@sc", 3, { mentions: false, references: true }), null);
});

test("file completion respects the caret, other triggers, and literal plus signs", () => {
  const options = { mentions: true, references: true, files: true };
  const at = (text: string) => completionQueryAt(text, text.length, options);
  assert.deepEqual(at("+"), { kind: "file", start: 0, end: 1, text: "" });
  assert.equal(at("#Objective +my file")?.text, "my file");
  assert.equal(at("+my file #work")?.kind, "reference");
  assert.equal(at("+file @agent")?.kind, "mention");
  assert.equal(at("C++"), null);
  assert.equal(at("1 + 2"), null);
  assert.equal(at("a+b"), null);
  assert.equal(at("+a\nb"), null);
});

test("file suggestions keep recency, rank names and descriptions and match nonconsecutive letters", () => {
  const files = [
    { name: "one.pdf", description: "The design guidelines" },
    { name: "Product design.png", description: "" },
    { name: "Design.png", description: "" },
  ];
  assert.deepEqual(matchingFiles(files, ""), files);
  assert.deepEqual(matchingFiles(files, "DESIGN"), [...files].reverse());
  assert.deepEqual(matchingFiles(files, "pdsg"), [files[1]]);
  assert.deepEqual(matchingFiles(files, "gdln"), [files[0]]);
  assert.deepEqual(matchingFiles(files, "missing"), []);
});
