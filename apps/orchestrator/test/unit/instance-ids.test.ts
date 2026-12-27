import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../../src/lib/ids.js";
import {
  NotAnAgentId,
  NotAnInstanceId,
  asAgentId,
  asInstanceId,
  isAgentId,
  isExtraInstanceId,
  isInstanceId,
  primaryInstanceId,
} from "../../src/lib/instance-ids.js";

const MALFORMED = ["", "../x", "a/b", "inst_short", "a b", " a_1", "a".repeat(65), "a.b", "_a"];

test("an agent id is a minted ULID id or a legacy path-safe id, and names its primary instance", () => {
  for (const id of [newId("a"), "studio", "a_1"]) {
    assert.equal(isAgentId(id), true, id);
    assert.equal(asAgentId(id), id);
    assert.equal(primaryInstanceId(id), id);
    assert.equal(isInstanceId(id), true, id);
    assert.equal(isExtraInstanceId(id), false, id);
  }
  assert.equal(isAgentId("a".repeat(64)), true);
});

test("an extra instance id is inst_ with a ULID, an instance id and never an agent id", () => {
  const extra = newId("inst");
  assert.equal(isExtraInstanceId(extra), true);
  assert.equal(isInstanceId(extra), true);
  assert.equal(isAgentId(extra), false);
  assert.throws(() => asAgentId(extra), NotAnAgentId);
  assert.throws(() => primaryInstanceId(extra), NotAnAgentId);
});

test("asInstanceId accepts both home forms: a primary's agent id and an extra instance's id", () => {
  const agentId = newId("a");
  const extra = newId("inst");
  assert.equal(asInstanceId(agentId), agentId);
  assert.equal(asInstanceId("studio"), "studio");
  assert.equal(asInstanceId(extra), extra);
});

test("malformed ids are neither agent ids nor instance ids", () => {
  for (const id of MALFORMED) {
    assert.equal(isAgentId(id), false, id);
    assert.equal(isInstanceId(id), false, id);
    assert.throws(() => asAgentId(id), NotAnAgentId, id);
    assert.throws(() => asInstanceId(id), NotAnInstanceId, id);
    assert.throws(() => primaryInstanceId(id), NotAnAgentId, id);
  }
});

test("the refusals are named errors", () => {
  assert.throws(() => asAgentId("../x"), { name: "NotAnAgentId" });
  assert.throws(() => asInstanceId("../x"), { name: "NotAnInstanceId" });
});
