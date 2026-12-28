import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@guildsrun/orchestrator/lib/ids.js";
import {
  type AgentId,
  type InstanceId,
  NotAnAgentId,
  NotAnInstanceId,
  asAgentId,
  asInstanceId,
  isAgentId,
  isExtraInstanceId,
  isInstanceId,
  primaryInstanceId,
} from "@guildsrun/orchestrator/lib/instance-ids.js";

test("the package exports a primary instance id equal to its agent id", () => {
  assert.equal(primaryInstanceId("a_1"), "a_1");
  assert.equal(isAgentId("a_1"), true);
  assert.equal(isInstanceId("a_1"), true);
  assert.equal(isExtraInstanceId("a_1"), false);
});

test("the package exports an extra instance id as an instance id and never an agent id", () => {
  const extra = newId("inst");
  assert.equal(asInstanceId(extra), extra);
  assert.equal(isInstanceId(extra), true);
  assert.equal(isExtraInstanceId(extra), true);
  assert.equal(isAgentId(extra), false);
  assert.throws(() => asAgentId(extra), NotAnAgentId);
});

test("the exported constructors refuse invalid ids", () => {
  assert.throws(() => asInstanceId("../other"), NotAnInstanceId);
  assert.throws(() => asAgentId(""), NotAnAgentId);
  assert.throws(() => asAgentId("a/b"), NotAnAgentId);
});

test("the exported id types are not assignable to each other", () => {
  const agentId: AgentId = asAgentId("a_1");
  const instanceId: InstanceId = primaryInstanceId(agentId);
  // @ts-expect-error an agent id is not an instance id
  const agentAsInstance: InstanceId = agentId;
  // @ts-expect-error an instance id is not an agent id
  const instanceAsAgent: AgentId = instanceId;
  assert.equal(agentAsInstance, instanceAsAgent);
});
