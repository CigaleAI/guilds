import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activityOutdated,
  canStop,
  instanceLabel,
  instanceOptions,
  instanceRunningRunId,
  instanceSignIns,
  instanceSuffix,
  instanceViewPath,
  readyInstanceOptions,
  instanceStatus,
  loginMissing,
  nextOrdinal,
  runningSummary,
  totalWorkspaceMib,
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

test("an instance's row reads its state, and what a ready one does", () => {
  const rows: Array<[Parameters<typeof instanceStatus>[0], string]> = [
    [{ state: "ready", runtime: "stopped" as const, generating: false }, "Stopped"],
    [{ state: "ready", runtime: "running" as const, generating: false }, "Running"],
    [{ state: "ready", runtime: "starting" as const, generating: false }, "Starting"],
    [{ state: "ready", runtime: "stopping" as const, generating: false }, "Stopping"],
    [{ state: "ready", runtime: "unknown" as const, generating: false }, "State unknown"],
    [{ state: "ready", runtime: "running" as const, generating: true }, "Generating"],
    [{ state: "provisioning", runtime: "stopped" as const, generating: false }, "Setting up"],
    [{ state: "removing", runtime: "running" as const, generating: false }, "Removing"],
  ];
  for (const [instance, label] of rows) assert.equal(instanceStatus(instance), label);
});

test("a missing login is flagged only for the harness a subscription agent runs on", () => {
  const logins = { codex: { seen_at: "2026-12-24T05:00:00Z", account: null } };
  assert.equal(loginMissing({ logins }, "codex"), false);
  assert.equal(loginMissing({ logins }, "claude-code"), true);
  assert.equal(loginMissing({ logins: {} }, null), false, "an agent on a key needs no login");
});

test("each instance's harness sign-in shows only on a subscription agent with several", () => {
  const signedIn = {
    ordinal: 1,
    logins: { codex: { seen_at: "2026-12-24T05:00:00Z", account: null } },
  };
  const fresh = { ordinal: 2, logins: {} };
  assert.deepEqual(instanceSignIns([signedIn, fresh], "codex"), [
    { ordinal: 1, signedIn: true },
    { ordinal: 2, signedIn: false },
  ]);
  assert.deepEqual(instanceSignIns([signedIn], "codex"), [], "one instance: as before");
  assert.deepEqual(
    instanceSignIns([signedIn, fresh], null),
    [],
    "an agent on a key needs no login",
  );
});

test("the instances' disk adds up the measured homes", () => {
  const rows: Array<[Array<{ workspace_mib: number | null }>, number | null]> = [
    [[{ workspace_mib: 100 }, { workspace_mib: 250 }], 350],
    [[{ workspace_mib: 100 }, { workspace_mib: null }], 100],
    [[{ workspace_mib: null }, { workspace_mib: null }], null],
  ];
  for (const [instances, total] of rows) assert.equal(totalWorkspaceMib(instances), total);
});

test("an instance's running run is its generating one, the first's taking runs without an instance", () => {
  const run = (id: string, instance_id: string | null, generating: boolean) => ({
    id,
    agent_id: "a_1",
    instance_id,
    generating,
  });
  const runs = [run("r_1", "inst_2", false), run("r_2", "inst_2", true), run("r_3", null, true)];
  assert.equal(instanceRunningRunId(runs, "inst_2"), "r_2");
  assert.equal(instanceRunningRunId(runs, "a_1"), "r_3");
  assert.equal(instanceRunningRunId(runs, "inst_3"), undefined);
});

test("the summary counts generating instances only when there are several", () => {
  assert.equal(runningSummary([{ generating: true }]), null);
  assert.equal(
    runningSummary([{ generating: true }, { generating: false }, { generating: true }]),
    "2 of 3 generating",
  );
});

test("an agent read as generating is outdated once its loaded instances show none generating", () => {
  const running = { generating: true };
  const stopped = { generating: false };
  assert.equal(activityOutdated(true, [running, running]), false, "2 of 2 running");
  assert.equal(activityOutdated(true, [running, stopped]), false, "1 of 2 running");
  assert.equal(activityOutdated(true, [stopped, stopped]), true, "0 of 2 running");
  assert.equal(activityOutdated(false, [stopped, stopped]), false, "already idle");
  assert.equal(activityOutdated(false, [running, stopped]), false, "idle agent, one running");
  assert.equal(activityOutdated(true, []), false, "instances not loaded");
  assert.equal(activityOutdated(true, [stopped]), true, "single instance stopped");
});

test("a picker offers each ready instance, and nothing while fewer than two are ready", () => {
  const one = {
    id: "a_1",
    ordinal: 1,
    state: "ready" as const,
    runtime: "stopped" as const,
    generating: false,
  };
  const two = {
    id: "inst_2",
    ordinal: 2,
    state: "ready" as const,
    runtime: "running" as const,
    generating: true,
  };
  const added = {
    id: "inst_3",
    ordinal: 3,
    state: "provisioning" as const,
    runtime: "stopped" as const,
    generating: false,
  };
  assert.deepEqual(instanceOptions([one, added]), []);
  assert.deepEqual(
    instanceOptions([one, two, added]).map((option) => [option.value, option.label]),
    [
      ["a_1", "Instance #1"],
      ["inst_2", "Instance #2"],
    ],
  );
});

test("a removed view's instance is picked from every ready instance, even the only one", () => {
  const options = readyInstanceOptions([
    { id: "a_1", ordinal: 1, state: "ready", runtime: "stopped" as const, generating: false },
    {
      id: "inst_3",
      ordinal: 3,
      state: "provisioning",
      runtime: "stopped" as const,
      generating: false,
    },
  ]);
  assert.deepEqual(
    options.map((option) => [option.value, option.label]),
    [["a_1", "Instance #1"]],
  );
});

test("a session's label names its instance after the first", () => {
  assert.equal(instanceSuffix(1), "");
  assert.equal(instanceSuffix(2), " · #2");
});

test("an instance's terminal and browser are under the agent's path for the first, else the instance's", () => {
  assert.equal(instanceViewPath("a_1", "a_1"), "api/agents/a_1");
  assert.equal(instanceViewPath("a_1", "inst_2"), "api/agents/a_1/instances/inst_2");
});

test("Stop is offered on every instance not known to be stopped, one of unknown state included", () => {
  const offered = (["stopped", "starting", "running", "stopping", "unknown"] as const).filter(
    (runtime) => canStop({ runtime }),
  );
  assert.deepEqual(offered, ["starting", "running", "stopping", "unknown"]);
});
