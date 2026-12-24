import assert from "node:assert/strict";
import { test } from "node:test";
import {
  instanceLabel,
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
