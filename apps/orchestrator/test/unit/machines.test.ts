import assert from "node:assert/strict";
import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { layOutAgentHomes } from "../../src/machines/layout.js";
import { tempDir } from "../helpers/env.js";
import {
  AGENT_MINIMUMS,
  MachineError,
  OVERCOMMIT,
  agentDirectory,
  agentMinimum,
  agentNeedsOf,
  agentsByInstance,
  agentsMinimum,
  belowMinimumMessage,
  carriesHarness,
  harnessMissingMessage,
  instanceCeiling,
  machineCapacity,
  machineFromRow,
  machineSize,
  isMadeSmaller,
  MachineBusyError,
  machineSizeChanged,
  plannedLoad,
  sizeMeets,
  validateMachineInput,
  type MachineAgent,
  type MachineRow,
} from "../../src/machines/index.js";
import { machineItem } from "../../src/machines/service.js";

const CUSTOM: MachineRow = {
  id: "mach_1",
  org_id: "org_1",
  name: "big",
  box: "custom",
  cpu: 2,
  memory_mib: 3072,
  max_workspace_mib: 10240,
  workspace_mib: null,
  harnesses: null,
};

test("each tier has its size, and a custom machine its own", () => {
  assert.deepEqual(machineSize({ box: "standard", cpu: null, memory_mib: null }), { cpu: 1, memory_mib: 2048 });
  assert.deepEqual(machineSize({ box: "code", cpu: null, memory_mib: null }), { cpu: 2, memory_mib: 4096 });
  assert.deepEqual(machineSize(CUSTOM), { cpu: 2, memory_mib: 3072 });
});

test("an agent's minimum is the largest of its capabilities' minimums, not their sum", () => {
  assert.deepEqual(agentMinimum({ browser: false, harness: null }), AGENT_MINIMUMS.base);
  assert.deepEqual(agentMinimum({ browser: true, harness: null }), AGENT_MINIMUMS.browser);
  assert.deepEqual(agentMinimum({ browser: true, harness: "codex" }), AGENT_MINIMUMS.harness);
  assert.deepEqual(
    agentsMinimum([
      { browser: true, harness: null },
      { browser: false, harness: null },
    ]),
    AGENT_MINIMUMS.browser,
  );
});

test("a subscription agent needs its harness and the harness minimum; an agent on a key needs no harness", () => {
  const subscription = agentNeedsOf({ browser: false, model: null, harness: "codex" });
  assert.deepEqual(subscription, { browser: false, harness: "codex" });
  assert.deepEqual(agentMinimum(subscription), AGENT_MINIMUMS.harness);
  assert.deepEqual(agentNeedsOf({ browser: true, model: "deepinfra/zai-org/GLM-5.3-Flash", harness: null }), { browser: true, harness: null });
  assert.deepEqual(agentsMinimum([{ browser: true, harness: null }, subscription]), AGENT_MINIMUMS.harness);
  assert.deepEqual(agentsMinimum([]), AGENT_MINIMUMS.base);
});

test("a machine carries a harness its image lists, and any before its container first started", () => {
  assert.equal(carriesHarness({ harnesses: null }, "claude-code"), true);
  assert.equal(carriesHarness({ harnesses: ["codex"] }, "codex"), true);
  assert.equal(carriesHarness({ harnesses: ["codex"] }, "claude-code"), false);
  assert.equal(
    harnessMissingMessage("a subscription agent", "claude-code", { name: "default" }),
    "a subscription agent runs on Claude Code, which default's image does not carry",
  );
});

test("a standard machine takes browser agents, a code machine subscription ones, a custom one by its size", () => {
  const standard = machineSize({ box: "standard", cpu: null, memory_mib: null });
  const code = machineSize({ box: "code", cpu: null, memory_mib: null });
  assert.equal(sizeMeets(standard, agentMinimum({ browser: true, harness: null })), true);
  assert.equal(sizeMeets(standard, agentMinimum({ browser: false, harness: "codex" })), false);
  assert.equal(sizeMeets(code, agentMinimum({ browser: true, harness: "codex" })), true);
  assert.equal(sizeMeets(machineSize(CUSTOM), agentMinimum({ browser: false, harness: "codex" })), false);
  assert.equal(
    belowMinimumMessage("dev", { browser: false, harness: "codex" }, CUSTOM),
    "dev needs a machine with at least 2 CPUs and 4 GiB; big has 2 CPUs and 3 GiB",
  );
});

test("a machine body: a custom machine has a size within the bounds, no other tier has one", () => {
  assert.deepEqual(validateMachineInput({ name: "default" }), {
    name: "default",
    box: "standard",
    cpu: null,
    memory_mib: null,
    max_workspace_mib: 10240,
  });
  assert.deepEqual(validateMachineInput({ name: "edge", box: "custom", cpu: 0.5, memory_mib: 512 }).cpu, 0.5);
  assert.equal(validateMachineInput({ name: "top", box: "custom", cpu: 4, memory_mib: 8192 }).memory_mib, 8192);
  assert.equal(validateMachineInput({ name: "q", box: "custom", cpu: 1.75, memory_mib: 1024 }).cpu, 1.75);
  for (const cpu of [0.25, 8.25, 1.1]) {
    assert.throws(
      () => validateMachineInput({ name: "m", box: "custom", cpu, memory_mib: 1024 }),
      /cpu must be between 0.5 and 8 in steps of 0.25/,
    );
  }
  for (const memory of [256, 8193, 1024.5]) {
    assert.throws(
      () => validateMachineInput({ name: "m", box: "custom", cpu: 2, memory_mib: memory }),
      /memory_mib must be an integer between 512 and 8192/,
    );
  }
  assert.throws(() => validateMachineInput({ name: "m", box: "code", cpu: 2 }), /only for a custom machine/);
  assert.throws(() => validateMachineInput({ name: "m", box: "lite" }), /box must be standard, code, or custom/);
  assert.throws(() => validateMachineInput({ name: "Bad Name" }), MachineError);
  assert.throws(() => validateMachineInput({}), /name is required/);
  const sized = { name: "m", size: 3 };
  assert.throws(() => validateMachineInput(sized), /unknown keys: size/);
  assert.throws(() => validateMachineInput({ name: "m", max_workspace_mib: 0 }), /max_workspace_mib/);
});

test("an update keeps what the body leaves out, and drops the size when the tier stops being custom", () => {
  assert.deepEqual(validateMachineInput({ max_workspace_mib: 20480 }, CUSTOM), {
    name: "big",
    box: "custom",
    cpu: 2,
    memory_mib: 3072,
    max_workspace_mib: 20480,
  });
  assert.equal(validateMachineInput({ cpu: 3 }, CUSTOM).memory_mib, 3072);
  const coded = validateMachineInput({ box: "code" }, CUSTOM);
  assert.equal(coded.cpu, null);
  assert.equal(coded.memory_mib, null);
  assert.throws(
    () => validateMachineInput({ box: "custom" }, { ...CUSTOM, box: "standard", cpu: null, memory_mib: null }),
    /cpu must be between/,
  );
});

test("a machine's planned load sums its agents' minimums, against its size times the overcommit", () => {
  assert.deepEqual(
    plannedLoad([
      { browser: true, harness: null },
      { browser: false, harness: null },
    ]),
    { cpu: 1.5, memory_mib: 2048 + 256 },
  );
  assert.deepEqual(machineCapacity({ cpu: 1, memory_mib: 2048 }), {
    cpu: OVERCOMMIT.cpu,
    memory_mib: 2048 * OVERCOMMIT.memory,
  });
});

function machineAgent(id: string, instances: number, overrides: Partial<MachineAgent> = {}): MachineAgent {
  return {
    id,
    name: id,
    guild_id: "g_1",
    guild_name: "guild",
    tie: "placed",
    instances,
    browser: false,
    model: null,
    harness: null,
    ...overrides,
  };
}

test("a machine's planned load counts each agent once per instance it has", () => {
  const twoByTwo = [machineAgent("a_1", 2), machineAgent("a_2", 2, { browser: true })];
  assert.deepEqual(plannedLoad(agentsByInstance(twoByTwo)), { cpu: 2 * 0.5 + 2 * 1, memory_mib: 2 * 256 + 2 * 2048 });
  const item = machineItem({ ...CUSTOM, allocated_workspace_mib: 40960, agents: twoByTwo }, new Set(["g_1"]));
  assert.equal(item.allocated_workspace_mib, 40960);
  assert.equal(item.planned_cpu, 3);
  assert.equal(item.planned_mib, 2 * 256 + 2 * 2048);
  const hidden = machineItem({ ...CUSTOM, allocated_workspace_mib: 40960, agents: twoByTwo }, new Set());
  assert.equal(hidden.allocated_workspace_mib, 40960, "hidden agents' instances reserve their disk too");
  assert.equal(hidden.hidden_instances, 4);
});

test("the boot layout moves each home into its machine's directory", async () => {
  const root = tempDir("guilds-layout-");
  mkdirSync(path.join(root, "a_1", ".browser"), { recursive: true });
  writeFileSync(path.join(root, "a_1", ".browser", "Cookies"), "logged-in");
  mkdirSync(path.join(root, "a_2"));
  mkdirSync(path.join(root, "mach_1", "a_2"), { recursive: true });
  writeFileSync(path.join(root, "mach_1", "a_2", "kept.txt"), "already laid out");
  await layOutAgentHomes({
    placements: async () => [
      { machineId: "mach_1", agentId: "a_1" },
      { machineId: "mach_1", agentId: "a_2" },
      { machineId: "mach_1", agentId: "a_3" },
    ],
    workspaceRootFor: async () => root,
  });
  assert.equal(readFileSync(path.join(root, "mach_1", "a_1", ".browser", "Cookies"), "utf8"), "logged-in");
  assert.equal(existsSync(path.join(root, "a_1")), false);
  assert.equal(readFileSync(path.join(root, "mach_1", "a_2", "kept.txt"), "utf8"), "already laid out");
  assert.equal(existsSync(path.join(root, "a_2")), true, "a home already in place is not overwritten");
  assert.equal(existsSync(path.join(root, "mach_1", "a_3")), false);
});

test("a machine's container is replaced only when its tier, CPUs, or memory change", () => {
  const standard: MachineRow = { ...CUSTOM, box: "standard", cpu: null, memory_mib: null };
  assert.equal(machineSizeChanged(standard, { ...standard, name: "renamed", max_workspace_mib: 1 }), false);
  assert.equal(machineSizeChanged(standard, { ...standard, box: "code" }), true);
  assert.equal(machineSizeChanged(CUSTOM, { ...CUSTOM }), false);
  assert.equal(machineSizeChanged(CUSTOM, { ...CUSTOM, cpu: 2.5 }), true);
  assert.equal(machineSizeChanged(CUSTOM, { ...CUSTOM, memory_mib: 4096 }), true);
  // A custom machine the size of the code tier is still another tier.
  assert.equal(machineSizeChanged({ ...CUSTOM, memory_mib: 4096 }, { ...standard, box: "code" }), true);
});

test("a machine is made smaller when it gets fewer CPUs or less memory, whatever the other does", () => {
  const code: MachineRow = { ...CUSTOM, box: "code", cpu: null, memory_mib: null };
  const custom = (cpu: number, memory_mib: number): MachineRow => ({ ...CUSTOM, cpu, memory_mib });
  assert.equal(isMadeSmaller(code, { ...code, box: "standard" }), true);
  assert.equal(isMadeSmaller(code, custom(4, 2048)), true);
  assert.equal(isMadeSmaller(code, custom(1, 8192)), true);
  assert.equal(isMadeSmaller(code, custom(2, 4096)), false);
  assert.equal(isMadeSmaller(code, custom(2, 6144)), false);
  assert.equal(isMadeSmaller({ ...code, box: "standard" }, code), false);
});

test("a machine at work says how many of its instances work", () => {
  const one = new MachineBusyError("build", 1);
  assert.deepEqual([one.status, one.name], [409, "MachineBusyError"]);
  assert.match(one.message, /^build cannot be made smaller while 1 instance is working on it; try again once it ends/);
  assert.match(new MachineBusyError("build", 3).message, /while 3 instances are working on it; try again once they end/);
});

test("a machine row reads its numeric CPUs as a number and keeps only the harnesses core knows", () => {
  assert.deepEqual(
    machineFromRow({ id: "mach_1", org_id: "org_1", name: "big", box: "custom", cpu: "1.5", memory_mib: 2048, max_workspace_mib: 4096, workspace_mib: 12, harnesses: ["codex", "pi"] }),
    { id: "mach_1", org_id: "org_1", name: "big", box: "custom", cpu: 1.5, memory_mib: 2048, max_workspace_mib: 4096, workspace_mib: 12, harnesses: ["codex"] },
  );
  const plain = machineFromRow({ id: "mach_2", org_id: "org_1", name: "default", box: "standard", cpu: null, memory_mib: null, max_workspace_mib: 10240, workspace_mib: null, harnesses: null });
  assert.equal(plain.cpu, null);
  assert.equal(plain.memory_mib, null);
  assert.equal(plain.workspace_mib, null);
  assert.equal(plain.harnesses, null, "before its container first started");
});

test("a machine body: each refusal names what is wrong", () => {
  const extra = { name: "m", zeta: 1, alpha: 2 };
  assert.throws(() => validateMachineInput(extra), /unknown keys: alpha, zeta/);
  assert.throws(() => validateMachineInput({ box: "code" }), /name is required/);
  assert.equal(validateMachineInput({ box: "code" }, CUSTOM).name, "big", "an update keeps the name");
  assert.equal(validateMachineInput({ name: "  spaced  " }).name, "spaced");
  for (const box of ["lite", "Custom"]) {
    assert.throws(() => validateMachineInput({ name: "m", box }), /box must be standard, code, or custom/);
  }
  assert.throws(() => validateMachineInput({ name: "m", box: "custom" }), /cpu must be between/);
  assert.throws(() => validateMachineInput({ name: "m", box: "custom", cpu: 1 }), /memory_mib must be an integer/);
  assert.deepEqual(validateMachineInput({ memory_mib: 1024 }, CUSTOM), {
    name: "big",
    box: "custom",
    cpu: 2,
    memory_mib: 1024,
    max_workspace_mib: 10240,
  });
  assert.throws(() => validateMachineInput({ name: "m", memory_mib: 1024 }), /only for a custom machine/);
  assert.throws(() => validateMachineInput({ cpu: 2 }, { ...CUSTOM, box: "code", cpu: null, memory_mib: null }), /only for a custom machine/);
  for (const cap of [1.5, -5, 0]) {
    assert.throws(
      () => validateMachineInput({ name: "m", max_workspace_mib: cap }),
      /max_workspace_mib must be a positive integer/,
    );
  }
  assert.equal(validateMachineInput({ name: "m", max_workspace_mib: 1 }).max_workspace_mib, 1);
  for (const call of [() => validateMachineInput({}), () => validateMachineInput({ name: "m", box: "x" })]) {
    assert.throws(call, (error: unknown) => error instanceof MachineError && error.status === 422);
  }
});

test("an agent's home is under its machine's directory, under the workspace root", () => {
  assert.equal(agentDirectory("/srv/workspaces", "mach_1", primaryInstanceId("a_1")), path.join("/srv/workspaces", "mach_1", "a_1"));
});

test("an instance's ceiling follows what its agent runs, and never exceeds its machine", () => {
  const large = { cpu: 8, memory_mib: 8192 };
  assert.deepEqual(instanceCeiling({ browser: true, harness: null }, large), { cpu: 1, memory_mib: 2048 });
  assert.deepEqual(instanceCeiling({ browser: false, harness: "codex" }, large), { cpu: 2, memory_mib: 4096 });
  assert.deepEqual(instanceCeiling({ browser: false, harness: null }, { cpu: 0.5, memory_mib: 512 }), { cpu: 0.5, memory_mib: 512 });
});
