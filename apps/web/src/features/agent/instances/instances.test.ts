import assert from "node:assert/strict";
import { test } from "node:test";
import {
  instanceLabel,
  instanceOptions,
  instanceSuffix,
  instanceViewPath,
  pickedInstance,
  instanceStatus,
  loginMissing,
  nextOrdinal,
  runningSummary,
} from "./instances";

test("an instance is named by its ordinal", () => {
  assert.equal(instanceLabel(3), "#3");
});

test("the next ordinal is the lowest free one from 2, none past the plan's allowance", () => {
  assert.equal(nextOrdinal([{ ordinal: 1 }], 3), 2);
  assert.equal(nextOrdinal([{ ordinal: 1 }, { ordinal: 3 }], 3), 2);
  assert.equal(nextOrdinal([{ ordinal: 1 }, { ordinal: 2 }], 3), 3);
  assert.equal(nextOrdinal([{ ordinal: 1 }, { ordinal: 2 }, { ordinal: 3 }], 3), null);
  assert.equal(nextOrdinal([{ ordinal: 1 }], 1), null, "one allowed: no Add");
});

test("an instance's row reads its state, and Running while it generates", () => {
  const rows: Array<[Parameters<typeof instanceStatus>[0], string]> = [
    [{ state: "ready", generating: false }, "Ready"],
    [{ state: "ready", generating: true }, "Running"],
    [{ state: "provisioning", generating: false }, "Setting up"],
    [{ state: "moving", generating: false }, "Moving"],
    [{ state: "removing", generating: false }, "Removing"],
  ];
  for (const [instance, label] of rows) assert.equal(instanceStatus(instance), label);
});

test("a missing login is flagged only for the harness a subscription agent runs on", () => {
  const logins = { codex: { seen_at: "2026-12-24T05:00:00Z", account: null } };
  assert.equal(loginMissing({ logins }, "codex"), false);
  assert.equal(loginMissing({ logins }, "claude-code"), true);
  assert.equal(loginMissing({ logins: {} }, null), false, "an agent on a key needs no login");
});

test("the summary counts running instances only when there are several", () => {
  assert.equal(runningSummary([{ generating: true }]), null);
  assert.equal(
    runningSummary([{ generating: true }, { generating: false }, { generating: true }]),
    "2 of 3 running",
  );
});

test("a picker offers Any and each ready instance, and nothing while fewer than two are ready", () => {
  const one = { id: "a_1", ordinal: 1, state: "ready" as const, generating: false };
  const two = { id: "inst_2", ordinal: 2, state: "ready" as const, generating: true };
  const moving = { id: "inst_3", ordinal: 3, state: "moving" as const, generating: false };
  assert.deepEqual(instanceOptions([one, moving], true), []);
  assert.deepEqual(
    instanceOptions([one, two, moving], true).map((option) => [option.value, option.label]),
    [
      ["any", "Any instance"],
      ["a_1", "Instance #1"],
      ["inst_2", "Instance #2"],
    ],
  );
  assert.equal(
    instanceOptions([one, two], false)[0]?.value,
    "a_1",
    "the CLI and Browser have no Any",
  );
  const options = instanceOptions([one, two], true);
  assert.equal(pickedInstance("any", options), undefined);
  assert.equal(pickedInstance("inst_2", options), "inst_2");
  assert.equal(pickedInstance("inst_gone", options), undefined, "a removed pick falls back to Any");
});

test("a session's label names its instance after the first", () => {
  assert.equal(instanceSuffix(1), "");
  assert.equal(instanceSuffix(2), " · #2");
});

test("an instance's terminal and browser are under the agent's path for the first, else the instance's", () => {
  assert.equal(instanceViewPath("a_1", "a_1"), "api/agents/a_1");
  assert.equal(instanceViewPath("a_1", "inst_2"), "api/agents/a_1/instances/inst_2");
});
