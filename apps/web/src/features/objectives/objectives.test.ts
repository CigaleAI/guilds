import assert from "node:assert/strict";
import { test } from "node:test";
import type { ObjectiveBriefEntry } from "../../api/types/objectives";
import { openRequest } from "../requests/testRequests";
import {
  activityLines,
  agentInCharge,
  briefSize,
  byteLength,
  defaultOperatorId,
  isActive,
  linkHost,
  listFilterOf,
  operatorName,
  sizeAgainstLimit,
  waitingLabel,
  wasChanged,
  writerKind,
} from "./objectives";
import { limits, objective } from "./testObjectives";

const ada = { type: "user", id: "u1", name: "Ada" } as const;
const scout = { type: "agent", id: "agent_1", name: "scout" } as const;

function entry(fields: Partial<ObjectiveBriefEntry> = {}): ObjectiveBriefEntry {
  return {
    id: "entry_1",
    position: 1,
    text: "Export every table",
    source_guild_seq: null,
    source_in_chat: false,
    created_by: ada,
    updated_by: ada,
    created_at: "2026-01-01T10:00:00.000Z",
    updated_at: "2026-01-01T10:00:00.000Z",
    ...fields,
  };
}

test("the first three states are active, and the last two closed", () => {
  assert.deepEqual(
    (["open", "blocked", "in_review", "done", "cancelled"] as const).map((state) =>
      isActive({ state }),
    ),
    [true, true, true, false, false],
  );
});

test("an address names a filter it knows, and the active objectives otherwise", () => {
  assert.equal(listFilterOf("closed"), "closed");
  assert.equal(listFilterOf("in_review"), "in_review");
  assert.equal(listFilterOf("everything"), "active");
  assert.equal(listFilterOf(undefined), "active");
});

test("a deleted agent in charge keeps its name, marked deleted", () => {
  assert.equal(agentInCharge(objective("o1")), "scout");
  assert.equal(agentInCharge(objective("o1", { agent: { id: null, name: "scout" } })), "scout (deleted)");
});

test("an operator who left the roster keeps their name, marked as having left", () => {
  assert.equal(operatorName(objective("o1")), null);
  const operator = { user_id: "u1", name: "Ada", on_roster: true };
  assert.equal(operatorName(objective("o1", { operator })), "Ada");
  assert.equal(
    operatorName(objective("o1", { operator: { user_id: null, name: "Ada", on_roster: false } })),
    "Ada (left the guild)",
  );
});

test("what an objective waits on reads as its line, its agent, or the operator its request asks", () => {
  const requests = new Map([["r1", openRequest("r1")]]);
  assert.equal(waitingLabel({ kind: "other", text: "the vendor's reply" }, requests), "the vendor's reply");
  assert.equal(waitingLabel({ kind: "agent", agent_id: "a2", agent_name: "writer" }, requests), "writer");
  assert.equal(
    waitingLabel({ kind: "agent", agent_id: null, agent_name: "writer" }, requests),
    "writer (deleted)",
  );
  assert.equal(waitingLabel({ kind: "request", request_id: "r1" }, requests), "Ada's answer to scout");
  assert.equal(waitingLabel({ kind: "request", request_id: "r9" }, requests), "a request");
  assert.equal(waitingLabel({ kind: "request", request_id: null }, requests), "a request");
});

test("a new objective is for its creator when they operate the guild, and otherwise for nobody", () => {
  const guild = { operators: [{ user_id: "u1", name: "Ada", role: "operator" as const }] };
  assert.equal(defaultOperatorId(guild, "u1"), "u1");
  assert.equal(defaultOperatorId(guild, "u2"), null);
});

test("sizes are UTF-8 bytes, written in the limit's unit with KB rounded up to one decimal", () => {
  assert.equal(byteLength("é✓"), 5);
  assert.equal(sizeAgainstLimit(45, 120), "45 of 120 bytes");
  assert.equal(sizeAgainstLimit(0, 32768), "0 of 32 KB");
  assert.equal(sizeAgainstLimit(1025, 32768), "1.1 of 32 KB");
  assert.equal(sizeAgainstLimit(30822, 32768), "30.1 of 32 KB");
});

test("a brief's size counts its bytes and its entries against their limits", () => {
  assert.equal(briefSize([], limits), "0 of 8 KB in 0 of 20 entries");
  assert.equal(
    briefSize([{ text: "a".repeat(1024) }, { text: "é" }], limits),
    "1.1 of 8 KB in 2 of 20 entries",
  );
});

test("a link shows the host it leads to", () => {
  assert.equal(linkHost("https://github.com/acme/app/pull/4"), "github.com");
  assert.equal(linkHost("http://localhost:3000/preview"), "localhost:3000");
  assert.equal(linkHost("not a url"), "not a url");
});

test("a writer is an agent or an operator", () => {
  assert.equal(writerKind(scout), "Agent");
  assert.equal(writerKind(ada), "Operator");
});

test("a brief entry was changed when another wrote it last, or its writer did later", () => {
  assert.equal(wasChanged(entry()), false);
  assert.equal(wasChanged(entry({ updated_by: scout })), true);
  assert.equal(wasChanged(entry({ updated_at: "2026-01-02T10:00:00.000Z" })), true);
});

test("an activity entry reads as one line per change, and a note as none", () => {
  assert.deepEqual(activityLines({ values: { kind: "created", title: "T", summary: "S" } }), [
    "Opened the objective",
  ]);
  assert.deepEqual(
    activityLines({
      values: { kind: "brief_changed", action: "edit", entry_id: "e1", before: "a", after: "b" },
    }),
    ["Changed a brief entry"],
  );
  assert.deepEqual(activityLines({ values: { kind: "spec_changed", version: 3, bytes: 120 } }), [
    "Saved the spec as v3",
  ]);
  assert.deepEqual(
    activityLines({
      values: {
        kind: "updated",
        changes: [
          { field: "state", before: "open", after: "blocked" },
          { field: "waiting_on", before: null, after: "the vendor's reply" },
          { field: "priority", before: "low", after: null },
        ],
      },
    }),
    ["State: open → blocked", "Waits on: none → the vendor's reply", "priority: low → none"],
  );
  assert.deepEqual(
    activityLines({
      values: { kind: "wait_ended", request_id: "r1", outcome: "answered", state: "in_review" },
    }),
    ["The request it waited on was answered; back to In review"],
  );
  assert.deepEqual(activityLines({ values: { kind: "note" } }), []);
});
