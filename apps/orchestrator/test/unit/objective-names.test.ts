import assert from "node:assert/strict";
import { test } from "node:test";
import { generateToolPrefix, isReservedToolPrefix } from "../../src/mcp/policy.js";
import { assertAvailableScriptName } from "../../src/scripts/validation.js";

const OBJECTIVE_TOOL_NAMES = [
  "objective_create",
  "objective_list",
  "objective_get",
  "objective_brief_write",
  "objective_spec_write",
  "objective_update",
  "objective_note",
];

test("no connector takes the objective tool prefix", () => {
  assert.equal(isReservedToolPrefix("objective"), true);
  assert.equal(generateToolPrefix("objective", []), "objective2");
});

test("no script takes the name of an objective tool", () => {
  for (const name of OBJECTIVE_TOOL_NAMES) {
    assert.throws(() => assertAvailableScriptName(name), /collides with a native or connection tool name/, name);
  }
  assert.doesNotThrow(() => assertAvailableScriptName("objective_report"));
});
