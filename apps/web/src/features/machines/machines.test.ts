import assert from "node:assert/strict";
import { test } from "node:test";
import type { Machine, ModelSource } from "../../api/types/agents";
import {
  agentMinimum,
  agentMinimums,
  agentsMinimum,
  canManageMachines,
  chosenMachine,
  customSizeErrors,
  diskBudget,
  formatMib,
  loadShares,
  machineAgentCount,
  machineAgentInstancesLabel,
  machineBoxLabel,
  machineBoxes,
  machineFormErrors,
  machineFormOf,
  machineInputOf,
  machineSlotCount,
  newMachineForm,
  overcommit,
  placementBudget,
  seededDiskMib,
  sizeMeets,
} from "./machines";

function machine(patch: Partial<Machine> = {}): Machine {
  return {
    id: "mach_1",
    name: "default",
    box: "standard",
    cpu: 1,
    memory_mib: 2048,
    max_workspace_mib: 10240,
    workspace_mib: null,
    allocated_workspace_mib: 0,
    planned_cpu: 0,
    planned_mib: 0,
    agents: [],
    hidden_agents: 0,
    hidden_slots: 0,
    harnesses: null,
    ...patch,
  };
}

const agent = (id: string, browser: boolean, model_source: ModelSource = "key") => ({
  id,
  name: id,
  guild_id: "g",
  guild_name: "guild",
  browser,
  model_source,
  slots: [0],
});

test("an agent's minimum is the largest of its capabilities' minimums, not their sum", () => {
  assert.deepEqual(
    agentMinimum({ browser: false, model_source: "key" }),
    agentMinimums.base,
  );
  assert.deepEqual(
    agentMinimum({ browser: true, model_source: "key" }),
    agentMinimums.browser,
  );
  assert.deepEqual(
    agentMinimum({ browser: true, model_source: "subscription" }),
    agentMinimums.harness,
  );
  assert.deepEqual(
    agentsMinimum([agent("a", true), agent("b", false)]),
    agentMinimums.browser,
  );
  assert.deepEqual(
    agentMinimum({ browser: false, model_source: "subscription" }),
    agentMinimums.harness,
  );
  assert.deepEqual(
    agentsMinimum([agent("a", true), agent("b", false, "subscription")]),
    agentMinimums.harness,
    "a subscription agent's harness sets its minimum",
  );
  assert.deepEqual(agentsMinimum([]), agentMinimums.base);
  assert.equal(sizeMeets(machine(), agentMinimums.browser), true);
  assert.equal(sizeMeets(machine(), agentMinimums.harness), false);
});

test("a placement starts from the server's plan, counts an agent already there once, and adds this agent's minimum", () => {
  const host = machine({
    planned_cpu: 2,
    planned_mib: 4096,
    agents: [agent("a", true), agent("b", true)],
  });
  assert.deepEqual(placementBudget(host, { browser: true, model_source: "key" }), {
    fits: true,
    minimum: agentMinimums.browser,
    planned: { cpu: 2, memory_mib: 4096 },
    adds: agentMinimums.browser,
  });
  // An agent already on the machine is not counted twice, and its new needs count.
  const moved = placementBudget(host, {
    id: "a",
    browser: true,
    model_source: "subscription",
  });
  assert.deepEqual(moved.planned, { cpu: 1, memory_mib: 2048 });
  assert.equal(moved.fits, false);
  // Agents of guilds the viewer cannot see are in the server's plan though not listed.
  const shared = placementBudget(machine({ planned_cpu: 1.5, hidden_agents: 1 }), {
    browser: false,
    model_source: "key",
  });
  assert.equal(shared.planned.cpu, 1.5);
});

test("a machine's capacity is its size times the overcommit, and the load warns past it", () => {
  const shares = loadShares(
    machine({ planned_cpu: 4.5, planned_mib: 4096 }),
    agentMinimums.browser,
  );
  assert.deepEqual(shares.cpu, { planned: 4.5, adds: 1, capacity: overcommit.cpu, over: true });
  assert.deepEqual(shares.memory, {
    planned: 4096,
    adds: 2048,
    capacity: 2048 * overcommit.memory,
    over: false,
  });
});

test("a machine's agent count includes those of guilds the viewer cannot see", () => {
  assert.equal(
    machineAgentCount(machine({ agents: [agent("a", false)], hidden_agents: 2 })),
    3,
  );
  assert.equal(machineAgentCount(machine()), 0);
});

test("a machine's slots count each instance, hidden agents' slots included", () => {
  const three = { ...agent("a", false), slots: [0, 2, 5] };
  assert.equal(
    machineSlotCount(machine({ agents: [three, agent("b", false)], hidden_agents: 2, hidden_slots: 3 })),
    7,
  );
  assert.equal(machineSlotCount(machine({ agents: [{ ...agent("c", false), slots: [] }] })), 1);
  assert.equal(machineSlotCount(machine()), 0);
});

test("an agent with several instances on a machine shows their count", () => {
  assert.equal(machineAgentInstancesLabel({ slots: [0, 2, 5] }), "×3");
  assert.equal(machineAgentInstancesLabel({ slots: [4] }), null);
});

test("the chosen machine, or the only one", () => {
  const one = [machine()];
  assert.equal(chosenMachine(one, "")?.id, "mach_1");
  const two = [machine(), machine({ id: "mach_2", name: "big", box: "code" })];
  assert.equal(chosenMachine(two, ""), undefined);
  assert.equal(chosenMachine(two, "mach_2")?.name, "big");
  assert.equal(chosenMachine(undefined, "mach_2"), undefined);
});

test("owners and admins manage machines", () => {
  assert.equal(canManageMachines("owner"), true);
  assert.equal(canManageMachines("admin"), true);
  assert.equal(canManageMachines("member"), false);
});

test("memory sizes read in MiB, then GiB", () => {
  assert.equal(formatMib(600), "600 MiB");
  assert.equal(formatMib(2048), "2 GiB");
  assert.equal(formatMib(2136), "2.1 GiB");
});

test("a machine form checks the name, a custom size, and the disk cap", () => {
  const form = { ...newMachineForm, name: "browsers" };
  assert.deepEqual(machineFormErrors(form), {});
  assert.match(machineFormErrors({ ...form, name: "Browsers" }).name ?? "", /Lowercase/);
  assert.match(machineFormErrors({ ...form, name: "" }).name ?? "", /Lowercase/);
  assert.match(
    machineFormErrors({ ...form, max_workspace_mib: "0" }).max_workspace_mib ?? "",
    /1 or more/,
  );
  // The size is checked on custom only.
  assert.deepEqual(machineFormErrors({ ...form, cpu: "99" }), {});
  const custom = { ...form, box: "custom" as const };
  assert.deepEqual(machineFormErrors(custom), {});
  assert.match(machineFormErrors({ ...custom, cpu: "0.25" }).cpu ?? "", /0.5 to 8 CPUs/);
  assert.match(machineFormErrors({ ...custom, cpu: "1.1" }).cpu ?? "", /steps of 0.25/);
  assert.equal(machineFormErrors({ ...custom, cpu: "3.75" }).cpu, undefined);
  assert.match(machineFormErrors({ ...custom, memory_mib: "256" }).memory_mib ?? "", /512 to 8192/);
  assert.match(
    machineFormErrors({ ...custom, memory_mib: "1024.5" }).memory_mib ?? "",
    /whole number/,
  );
});

test("a custom size keeps CPUs in quarter steps within bounds", () => {
  const size = { cpu: "2", memory_mib: "4096" };
  assert.deepEqual(customSizeErrors(size), {});
  for (const cpu of ["0.5", "4", "0.75"])
    assert.equal(customSizeErrors({ ...size, cpu }).cpu, undefined);
  for (const cpu of ["", " ", "0.25", "8.25", "1.1", "abc", "Infinity", "NaN", "-1"]) {
    assert.match(
      customSizeErrors({ ...size, cpu }).cpu ?? "",
      /0.5 to 8 CPUs, in steps of 0.25/,
      cpu,
    );
  }
});

test("a custom size keeps memory a whole number of MiB within bounds", () => {
  const size = { cpu: "2", memory_mib: "4096" };
  for (const memory_mib of ["512", "8192", " 1024 "]) {
    assert.equal(customSizeErrors({ ...size, memory_mib }).memory_mib, undefined, memory_mib);
  }
  for (const memory_mib of ["", "511", "8193", "1e3", "-512", "2048.0"]) {
    assert.match(
      customSizeErrors({ ...size, memory_mib }).memory_mib ?? "",
      /512 to 8192/,
      memory_mib,
    );
  }
  assert.deepEqual(Object.keys(customSizeErrors({ cpu: "9", memory_mib: "9" })).sort(), [
    "cpu",
    "memory_mib",
  ]);
});

test("a machine name and disk cap follow the server's rules", () => {
  const form = { ...newMachineForm, name: "browsers" };
  assert.equal(machineFormErrors({ ...form, name: " browsers " }).name, undefined);
  assert.equal(machineFormErrors({ ...form, name: `a${"b".repeat(62)}` }).name, undefined);
  for (const name of [`a${"b".repeat(63)}`, "1box", "-box", "box_1"]) {
    assert.match(machineFormErrors({ ...form, name }).name ?? "", /Lowercase/, name);
  }
  assert.equal(machineFormErrors({ ...form, max_workspace_mib: "1" }).max_workspace_mib, undefined);
  for (const max_workspace_mib of ["", "1.5", "-3", "ten"]) {
    assert.match(
      machineFormErrors({ ...form, max_workspace_mib }).max_workspace_mib ?? "",
      /1 or more/,
    );
  }
  // A tier is never refused here: the server refuses a standard tier under a subscription agent.
  assert.equal(machineFormErrors({ ...form, box: "standard" }).box, undefined);
});

test("the body sends a size only for a custom machine", () => {
  const custom = machineInputOf({
    ...newMachineForm,
    name: " big ",
    box: "custom",
    cpu: "2.5",
    memory_mib: "6144",
  });
  assert.deepEqual(custom, {
    name: "big",
    box: "custom",
    cpu: 2.5,
    memory_mib: 6144,
    max_workspace_mib: 10240,
  });
  const code = machineInputOf({ ...newMachineForm, name: "big", box: "code", cpu: "2.5" });
  assert.deepEqual(code, { name: "big", box: "code", max_workspace_mib: 10240 });
  const stored = machineFormOf(
    machine({ box: "code", cpu: 2, memory_mib: 4096, max_workspace_mib: 20480 }),
  );
  assert.deepEqual(stored, {
    name: "default",
    box: "code",
    cpu: "2",
    memory_mib: "4096",
    max_workspace_mib: "20480",
  });
});

test("an agent's disk cap is weighed against what the other agents' caps reserve", () => {
  const host = machine({ max_workspace_mib: 10240, allocated_workspace_mib: 6144 });
  assert.deepEqual(diskBudget(host, 4096), {
    freeMib: null,
    othersMib: 6144,
    unreservedMib: 4096,
    addsMib: 4096,
    machineMib: 10240,
    over: false,
  });
  assert.equal(diskBudget(host, 4097).over, true);
  assert.equal(diskBudget(machine({ workspace_mib: 3072 }), 1024).freeMib, 10240 - 3072);
  const placed = diskBudget(host, 2048, 2048);
  assert.equal(placed.othersMib, 4096);
  assert.equal(placed.unreservedMib, 6144);
  const full = diskBudget(machine({ allocated_workspace_mib: 20480 }), 1024);
  assert.equal(full.unreservedMib, 0);
  assert.equal(full.over, true);
});

test("a new agent's disk cap starts within the machine's unreserved disk when it fits", () => {
  assert.equal(seededDiskMib(machine(), 10240), 10240);
  assert.equal(seededDiskMib(machine({ allocated_workspace_mib: 6144 }), 10240), 4096);
  assert.equal(seededDiskMib(machine({ allocated_workspace_mib: 9728 }), 10240), 10240);
  assert.equal(seededDiskMib(machine({ max_workspace_mib: 40960 }), 10240), 10240);
});

test("the form offers every box a machine has a label for, standard first", () => {
  assert.deepEqual([...machineBoxes], Object.keys(machineBoxLabel));
});
