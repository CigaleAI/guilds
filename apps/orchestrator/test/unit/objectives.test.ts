import assert from "node:assert/strict";
import { test } from "node:test";
import type { ObjectiveRow } from "../../src/db/objectives.js";
import { assertWaitable, describeWaiting, planBrief, planUpdate, replacePassage, specHash } from "../../src/objectives/changes.js";
import { ObjectiveError } from "../../src/objectives/errors.js";
import { assertWithinBytes, assertWithinCount, byteLength, countAgainstLimit, sizeAgainstLimit } from "../../src/objectives/limits.js";
import {
  decodeCursor,
  encodeCursor,
  filterStates,
  validateLine,
  validateLink,
  validateReason,
  validateState,
  validateText,
} from "../../src/objectives/validation.js";

const NOW = new Date("2026-03-01T10:00:00.000Z");

function objective(overrides: Partial<ObjectiveRow> = {}): ObjectiveRow {
  return {
    id: "obj_1",
    org_id: "org_1",
    guild_id: "guild_1",
    title: "Ship the importer",
    summary: "CSV import for contacts",
    state: "open",
    state_before_blocked: null,
    waiting_kind: null,
    waiting_request_id: null,
    waiting_agent_id: null,
    waiting_agent_name: null,
    waiting_text: null,
    agent_id: "a_1",
    agent_name: "scout",
    operator_user_id: null,
    operator_name: null,
    links: [],
    spec_text: "",
    spec_version: 1,
    spec_hash: specHash(""),
    created_by_type: "agent",
    created_by_id: "a_1",
    created_by_name: "scout",
    created_at: "2026-03-01T09:00:00.000Z",
    updated_at: "2026-03-01T09:00:00.000Z",
    closed_at: null,
    operator_on_roster: false,
    ...overrides,
  };
}

const BLOCKED = objective({ state: "blocked", state_before_blocked: "in_review", waiting_kind: "other", waiting_text: "the vendor" });

function refusal(run: () => unknown): ObjectiveError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ObjectiveError, String(error));
    return error;
  }
  throw new assert.AssertionError({ message: "nothing was refused" });
}

test("a size is counted in UTF-8 bytes and written in the unit of its limit", () => {
  assert.equal(byteLength("é😀"), 6);
  assert.equal(sizeAgainstLimit("spec", 30_822, 32 * 1024), "spec: 30.1 of 32 KB");
  assert.equal(sizeAgainstLimit("title", 40, 120), "title: 40 of 120 bytes");
  assert.equal(countAgainstLimit("links", 3, 20), "links: 3 of 20");
});

test("a write past a limit is refused with the limit, the size now, and the size it would make", () => {
  assert.doesNotThrow(() => assertWithinBytes("spec", { now: 0, would: 32 * 1024 }, 32 * 1024));
  const spec = refusal(() => assertWithinBytes("spec", { now: 30_822, would: 36_045 }, 32 * 1024));
  assert.equal(spec.status, 422);
  assert.equal(spec.message, "spec would be 35.3 KB; the limit is 32 KB and it is 30.1 KB now. Condense the spec and write again.");
  assert.equal(
    refusal(() => assertWithinBytes("title", { now: 40, would: 130 }, 120)).message,
    "title would be 130 bytes; the limit is 120 bytes and it is 40 bytes now. Condense the title and write again.",
  );
  assert.doesNotThrow(() => assertWithinCount("links", { now: 19, would: 20 }, 20, "Remove links"));
  assert.equal(
    refusal(() => assertWithinCount("links", { now: 20, would: 21 }, 20, "Remove links")).message,
    "links would be 21; the limit is 20 and there are 20 now. Remove links and write again.",
  );
});

test("a line is trimmed, required, one line, and within its limit", () => {
  assert.equal(validateLine("title", 120, "  Ship it  "), "Ship it");
  assert.match(refusal(() => validateLine("title", 120, "   ")).message, /title is required/);
  assert.match(refusal(() => validateLine("summary", 200, "one\ntwo")).message, /summary is one line/);
  assert.match(refusal(() => validateLine("title", 120, "é".repeat(61), "old")).message, /would be 122 bytes; the limit is 120 bytes and it is 3 bytes now/);
  assert.match(refusal(() => validateText("spec", "a\u0000b")).message, /NUL/);
});

test("a reason is required of a write that needs one, and empty where it is left out", () => {
  assert.equal(validateReason(" the operator asked ", true), "the operator asked");
  assert.equal(validateReason(undefined, false), "");
  assert.equal(validateReason("  ", false), "");
  assert.match(refusal(() => validateReason(undefined, true)).message, /reason is required/);
  assert.match(refusal(() => validateReason("x".repeat(201), true)).message, /reason would be 201 bytes/);
});

test("a link is a label and an http or https URL", () => {
  assert.deepEqual(validateLink({ label: " PR ", url: "https://example.com/pr/1" }), { label: "PR", url: "https://example.com/pr/1" });
  assert.match(refusal(() => validateLink({ label: "x", url: "javascript:alert(1)" })).message, /http or https/);
  assert.match(refusal(() => validateLink({ label: "x", url: "not a url" })).message, /http or https/);
  assert.match(refusal(() => validateLink({ label: "l".repeat(81), url: "https://example.com" })).message, /link label would be 81 bytes/);
  assert.match(refusal(() => validateLink({ label: "x", url: `https://example.com/${"p".repeat(300)}` })).message, /link URL would be/);
});

test("a list is filtered by a state, by active or closed, or not at all", () => {
  assert.equal(filterStates(undefined), undefined);
  assert.equal(filterStates("all"), undefined);
  assert.deepEqual(filterStates("active"), ["open", "blocked", "in_review"]);
  assert.deepEqual(filterStates("closed"), ["done", "cancelled"]);
  assert.deepEqual(filterStates("in_review"), ["in_review"]);
  assert.match(refusal(() => filterStates("paused")).message, /state must be one of all, active, closed, open/);
  assert.equal(validateState("done"), "done");
  assert.match(refusal(() => validateState("paused")).message, /state must be one of open, blocked/);
});

test("a cursor is read back as the parts it was written from, and any other text is refused", () => {
  assert.deepEqual(decodeCursor("before", encodeCursor(["2026-03-01 10:00:00+00", "obj_1"]), 2), ["2026-03-01 10:00:00+00", "obj_1"]);
  for (const bad of ["nonsense", encodeCursor(["one"]), Buffer.from("[1,2]").toString("base64url")]) {
    assert.match(refusal(() => decodeCursor("before", bad, 2)).message, /before is not a cursor this box returned/);
  }
});

test("an update records each field it changes, and nothing for a field it repeats", () => {
  const plan = planUpdate(objective(), { title: "Ship the importer", summary: "CSV and TSV import" }, NOW);
  assert.deepEqual(plan.patch, { summary: "CSV and TSV import" });
  assert.deepEqual(plan.changes, [{ field: "summary", before: "CSV import for contacts", after: "CSV and TSV import" }]);
  assert.deepEqual(planUpdate(objective(), {}, NOW), { patch: {}, changes: [] });
});

test("blocking an active objective names what it waits on and keeps the state it returns to", () => {
  const plan = planUpdate(objective({ state: "in_review" }), { state: "blocked", waitingOn: { kind: "agent", agentId: "a_2", agentName: "builder" } }, NOW);
  assert.deepEqual(plan.patch, {
    state: "blocked",
    state_before_blocked: "in_review",
    waiting_kind: "agent",
    waiting_request_id: null,
    waiting_agent_id: "a_2",
    waiting_agent_name: "builder",
    waiting_text: null,
  });
  assert.deepEqual(plan.changes, [
    { field: "state", before: "in_review", after: "blocked" },
    { field: "waiting_on", before: null, after: "agent builder" },
  ]);
  assert.match(refusal(() => planUpdate(objective(), { state: "blocked" }, NOW)).message, /blocked requires waiting_on/);
  assert.match(
    refusal(() => planUpdate(objective({ state: "done" }), { state: "blocked", waitingOn: { kind: "other", text: "x" } }, NOW)).message,
    /only an active objective can be blocked; this one is done/,
  );
  assert.match(refusal(() => planUpdate(objective(), { waitingOn: { kind: "other", text: "x" } }, NOW)).message, /waiting_on goes with the state blocked/);
});

test("changing what a blocked objective waits on keeps the state it returns to", () => {
  const plan = planUpdate(BLOCKED, { waitingOn: { kind: "request", requestId: "req_1" } }, NOW);
  assert.deepEqual(plan.patch, {
    waiting_kind: "request",
    waiting_request_id: "req_1",
    waiting_agent_id: null,
    waiting_agent_name: null,
    waiting_text: null,
  });
  assert.deepEqual(plan.changes, [{ field: "waiting_on", before: "the vendor", after: "request req_1" }]);
  assert.deepEqual(planUpdate(BLOCKED, { state: "blocked" }, NOW).changes, []);
  assert.deepEqual(planUpdate(BLOCKED, { state: "blocked", waitingOn: { kind: "other", text: "the vendor" } }, NOW).changes, []);
});

test("a state other than blocked clears the wait, and a closed state is stamped until it is left", () => {
  const done = planUpdate(BLOCKED, { state: "done" }, NOW);
  assert.deepEqual(done.patch, {
    state: "done",
    state_before_blocked: null,
    waiting_kind: null,
    waiting_request_id: null,
    waiting_agent_id: null,
    waiting_agent_name: null,
    waiting_text: null,
    closed_at: NOW.toISOString(),
  });
  assert.deepEqual(done.changes, [
    { field: "state", before: "blocked", after: "done" },
    { field: "waiting_on", before: "the vendor", after: null },
  ]);
  const closed = objective({ state: "done", closed_at: "2026-02-01T00:00:00.000Z" });
  assert.deepEqual(planUpdate(closed, { state: "cancelled" }, NOW).patch, { state: "cancelled" });
  assert.deepEqual(planUpdate(closed, { state: "in_review" }, NOW).patch, { state: "in_review", closed_at: null });
});

test("the people of an objective change by id, and the operator is cleared with null", () => {
  const held = objective({ operator_user_id: "user_1", operator_name: "ada" });
  const plan = planUpdate(held, { agent: { id: "a_2", name: "builder" }, operator: null }, NOW);
  assert.deepEqual(plan.patch, { agent_id: "a_2", agent_name: "builder", operator_user_id: null, operator_name: null });
  assert.deepEqual(plan.changes, [
    { field: "agent", before: "scout", after: "builder" },
    { field: "operator", before: "ada", after: null },
  ]);
  assert.deepEqual(planUpdate(held, { agent: { id: "a_1", name: "scout" }, operator: { userId: "user_1", name: "ada" } }, NOW).changes, []);
  assert.deepEqual(planUpdate(objective(), { operator: { userId: "user_2", name: "bob" } }, NOW).changes, [
    { field: "operator", before: null, after: "bob" },
  ]);
});

test("links are removed by URL and added once per URL, up to the limit", () => {
  const pr = { label: "PR", url: "https://example.com/pr/1" };
  const preview = { label: "Preview", url: "https://preview.example.com" };
  const held = objective({ links: [pr, preview] });
  const plan = planUpdate(held, { removeLinks: [pr.url, "https://example.com/unknown"], addLinks: [{ label: "Staging", url: preview.url }, pr] }, NOW);
  assert.deepEqual(plan.patch.links, [{ label: "Staging", url: preview.url }, pr]);
  assert.deepEqual(plan.changes, [
    { field: "link", before: "PR https://example.com/pr/1", after: null },
    { field: "link", before: "Preview https://preview.example.com", after: "Staging https://preview.example.com" },
    { field: "link", before: null, after: "PR https://example.com/pr/1" },
  ]);
  assert.deepEqual(planUpdate(held, { addLinks: [pr], removeLinks: ["https://example.com/unknown"] }, NOW).changes, []);
  const full = objective({ links: Array.from({ length: 20 }, (_, index) => ({ label: `l${index}`, url: `https://example.com/${index}` })) });
  assert.match(
    refusal(() => planUpdate(full, { addLinks: [pr] }, NOW)).message,
    /links would be 21; the limit is 20 and there are 20 now\. Remove the links that no longer matter and write again\./,
  );
});

test("an objective waits on an open request whose question is linked to it", () => {
  assert.doesNotThrow(() => assertWaitable(objective(), "req_1", { id: "req_1", state: "open", objective_id: "obj_1" }));
  assert.match(refusal(() => assertWaitable(objective(), "req_1", null)).message, /this guild has no request req_1/);
  assert.match(
    refusal(() => assertWaitable(objective(), "req_1", { id: "req_1", state: "answered", objective_id: "obj_1" })).message,
    /request req_1 is answered/,
  );
  for (const linked of [null, "obj_2"]) {
    assert.match(
      refusal(() => assertWaitable(objective(), "req_1", { id: "req_1", state: "open", objective_id: linked })).message,
      /the question of request req_1 is not linked to this objective/,
    );
  }
});

test("what an objective waits on reads as one line", () => {
  assert.equal(describeWaiting(objective()), null);
  assert.equal(describeWaiting(BLOCKED), "the vendor");
  assert.equal(describeWaiting({ waiting_kind: "request", waiting_request_id: null, waiting_agent_name: null, waiting_text: null }), "request (deleted)");
  assert.equal(describeWaiting({ waiting_kind: "agent", waiting_request_id: null, waiting_agent_name: "builder", waiting_text: null }), "agent builder");
});

test("a passage is replaced when it occurs exactly once", () => {
  assert.equal(replacePassage("one two three", "two", "2"), "one 2 three");
  assert.equal(replacePassage("a $& b", "$&", "$1"), "a $1 b");
  assert.match(refusal(() => replacePassage("one two", "four", "4")).message, /old_text occurs 0 times in the spec/);
  assert.match(refusal(() => replacePassage("one one", "one", "1")).message, /old_text occurs 2 times in the spec/);
  assert.match(refusal(() => replacePassage("one", "", "1")).message, /old_text is required/);
});

test("a brief takes an entry, an edit, and a removal, within its limits", () => {
  const entries = [
    { id: "e_1", position: 1, text: "Import contacts from CSV" },
    { id: "e_3", position: 3, text: "é" },
  ];
  assert.deepEqual(planBrief(entries, { action: "add", text: " Keep duplicates out " }), {
    action: "add",
    position: 4,
    text: " Keep duplicates out ",
    bytes: 47,
    entries: 3,
  });
  assert.deepEqual(planBrief([], { action: "add", text: "x" }), { action: "add", position: 1, text: "x", bytes: 1, entries: 1 });
  assert.deepEqual(planBrief(entries, { action: "edit", entryId: "e_3", text: "ok" }), {
    action: "edit",
    entry: entries[1],
    text: "ok",
    bytes: 26,
    entries: 2,
  });
  assert.equal(planBrief(entries, { action: "edit", entryId: "e_3", text: "é" }), null);
  assert.deepEqual(planBrief(entries, { action: "remove", entryId: "e_1" }), { action: "remove", entry: entries[0], bytes: 2, entries: 1 });
  assert.equal(refusal(() => planBrief(entries, { action: "remove", entryId: "e_2" })).status, 404);
  assert.match(refusal(() => planBrief(entries, { action: "add", text: "  " })).message, /a brief entry needs text/);
  assert.match(
    refusal(() => planBrief(entries, { action: "edit", entryId: "e_3", text: "x".repeat(2049) })).message,
    /brief entry would be 2\.1 KB; the limit is 2 KB and it is 0\.1 KB now\. Condense the entry, or move its detail to the spec, and write again\./,
  );
  const full = Array.from({ length: 4 }, (_, index) => ({ id: `e_${index}`, position: index + 1, text: "x".repeat(2048) }));
  assert.match(
    refusal(() => planBrief(full, { action: "add", text: "one more" })).message,
    /brief would be 8\.1 KB; the limit is 8 KB and it is 8 KB now\. Condense the brief: merge entries, or move detail to the spec, and write again\./,
  );
  const many = Array.from({ length: 20 }, (_, index) => ({ id: `e_${index}`, position: index + 1, text: "x" }));
  assert.match(
    refusal(() => planBrief(many, { action: "add", text: "one more" })).message,
    /brief entries would be 21; the limit is 20 and there are 20 now\. Merge entries of the brief and write again\./,
  );
});
