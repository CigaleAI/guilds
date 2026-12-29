import assert from "node:assert/strict";
import { test } from "node:test";
import type { Machine, ModelSource } from "../../api/types/agents";
import {
  agentInstanceCount,
  agentMinimum,
  agentMinimums,
  agentsMinimum,
  canManageMachines,
  chosenMachine,
  customSizeErrors,
  diskAdvice,
  diskBudget,
  formatMib,
  loadShares,
  machineAgentCount,
  machineDeleteBlocker,
  machineAgentInstancesLabel,
  machineBoxLabel,
  machineBoxes,
  machineFormErrors,
  machineFormOf,
  machineInputOf,
  machineInstanceCount,
  machineResizeNote,
  machineTieLabel,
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
    hidden_instances: 0,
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
  tie: "placed" as const,
  instances: 1,
});

test("an agent's minimum is the largest of its capabilities' minimums, not their sum", () => {
  assert.deepEqual(agentMinimum({ browser: false, model_source: "key" }), agentMinimums.base);
  assert.deepEqual(agentMinimum({ browser: true, model_source: "key" }), agentMinimums.browser);
  assert.deepEqual(
    agentMinimum({ browser: true, model_source: "subscription" }),
    agentMinimums.harness,
  );
  assert.deepEqual(agentsMinimum([agent("a", true), agent("b", false)]), agentMinimums.browser);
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
  assert.deepEqual(placementBudget(host, { instances: 1, browser: true, model_source: "key" }), {
    fits: true,
    minimum: agentMinimums.browser,
    planned: { cpu: 2, memory_mib: 4096 },
    adds: agentMinimums.browser,
  });
  // An agent already on the machine is not counted twice, and its new needs count.
  const moved = placementBudget(host, {
    id: "a",
    instances: 1,
    browser: true,
    model_source: "subscription",
  });
  assert.deepEqual(moved.planned, { cpu: 1, memory_mib: 2048 });
  assert.equal(moved.fits, false);
  // Agents of guilds the viewer cannot see are in the server's plan though not listed.
  const shared = placementBudget(machine({ planned_cpu: 1.5, hidden_agents: 1 }), {
    instances: 1,
    browser: false,
    model_source: "key",
  });
  assert.equal(shared.planned.cpu, 1.5);
});

test("a placement counts an agent with several instances once per instance", () => {
  // Two browser agents with two instances each: four minimums planned.
  const host = machine({
    box: "code",
    cpu: 2,
    memory_mib: 4096,
    planned_cpu: 4,
    planned_mib: 4 * 2048,
    agents: [
      { ...agent("a", true), instances: 2 },
      { ...agent("b", true), instances: 2 },
    ],
  });
  const edited = placementBudget(host, {
    id: "a",
    instances: 2,
    browser: true,
    model_source: "subscription",
  });
  assert.deepEqual(edited.planned, { cpu: 2, memory_mib: 2 * 2048 });
  assert.deepEqual(edited.adds, { cpu: 2 * 2, memory_mib: 2 * 4096 });
  const target = machine({ id: "mach_2", box: "code", cpu: 2, memory_mib: 4096 });
  const moved = placementBudget(target, {
    id: "a",
    instances: 2,
    browser: true,
    model_source: "key",
  });
  assert.deepEqual(moved.planned, { cpu: 0, memory_mib: 0 });
  assert.deepEqual(moved.adds, { cpu: 2, memory_mib: 2 * 2048 });
  assert.deepEqual(moved.minimum, agentMinimums.browser, "the fit is per instance");
});

test("an agent's instance count is those it has on its machine, 1 when not placed", () => {
  const machines = [
    machine({ agents: [agent("b", false)] }),
    machine({ id: "mach_2", agents: [{ ...agent("a", false), instances: 3 }] }),
  ];
  assert.equal(agentInstanceCount(machines, "a"), 3);
  assert.equal(agentInstanceCount(machines, "b"), 1);
  assert.equal(agentInstanceCount(machines, undefined), 1);
  assert.equal(agentInstanceCount([], "a"), 1);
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
  assert.equal(machineAgentCount(machine({ agents: [agent("a", false)], hidden_agents: 2 })), 3);
  assert.equal(machineAgentCount(machine()), 0);
});

test("a machine counts each instance, hidden agents' included", () => {
  const three = { ...agent("a", false), instances: 3 };
  assert.equal(
    machineInstanceCount(
      machine({ agents: [three, agent("b", false)], hidden_agents: 2, hidden_instances: 3 }),
    ),
    7,
  );
  assert.equal(machineInstanceCount(machine()), 0);
});

test("an agent with several instances on a machine shows their count", () => {
  assert.equal(machineAgentInstancesLabel({ instances: 3 }), "×3");
  assert.equal(machineAgentInstancesLabel({ instances: 1 }), null);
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

test("the form says when a size is smaller than the machine's, which stops its instances", () => {
  const code = machine({ box: "code", cpu: 2, memory_mib: 4096 });
  const form = machineFormOf(code);
  const custom = { ...form, box: "custom" as const };
  for (const kept of [form, custom, { ...custom, cpu: "3" }, { ...custom, memory_mib: "8192" }]) {
    assert.match(machineResizeNote(code, kept), /once it is not generating/);
  }
  for (const smaller of [
    { ...form, box: "standard" as const },
    { ...custom, cpu: "1", memory_mib: "8192" },
    { ...custom, cpu: "4", memory_mib: "2048" },
  ]) {
    assert.match(machineResizeNote(code, smaller), /stops the machine's running instances, and is refused/);
  }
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
  const cap = (capMib: number, ownMib = 0) => ({ capMib, ownMib, instances: 1 });
  assert.deepEqual(diskBudget(host, cap(4096)), {
    freeMib: null,
    othersMib: 6144,
    unreservedMib: 4096,
    addsMib: 4096,
    instances: 1,
    safeCapMib: 4096,
    machineMib: 10240,
    over: false,
  });
  assert.equal(diskBudget(host, cap(4097)).over, true);
  assert.equal(diskBudget(machine({ workspace_mib: 3072 }), cap(1024)).freeMib, 10240 - 3072);
  const placed = diskBudget(host, cap(2048, 2048));
  assert.equal(placed.othersMib, 4096);
  assert.equal(placed.unreservedMib, 6144);
  const full = diskBudget(machine({ allocated_workspace_mib: 20480 }), cap(1024));
  assert.equal(full.unreservedMib, 0);
  assert.equal(full.over, true);
});

test("an agent with several instances reserves its disk cap once per instance home", () => {
  // Two agents with two 10 GiB homes each reserve 40 GiB of a 50 GiB machine.
  const host = machine({ max_workspace_mib: 51200, allocated_workspace_mib: 4 * 10240 });
  const edited = diskBudget(host, { capMib: 12288, ownMib: 10240, instances: 2 });
  assert.equal(edited.othersMib, 2 * 10240);
  assert.equal(edited.unreservedMib, 51200 - 2 * 10240);
  assert.equal(edited.addsMib, 2 * 12288);
  assert.equal(edited.safeCapMib, (51200 - 2 * 10240) / 2);
  assert.equal(edited.over, false);
  assert.equal(diskBudget(host, { capMib: 15361, ownMib: 10240, instances: 2 }).over, true);
  const target = machine({ max_workspace_mib: 20480, allocated_workspace_mib: 0 });
  const moved = diskBudget(target, { capMib: 10240, ownMib: 0, instances: 3 });
  assert.equal(moved.othersMib, 0);
  assert.equal(moved.addsMib, 3 * 10240);
  assert.equal(moved.safeCapMib, Math.floor(20480 / 3));
  assert.equal(moved.over, true);
});

test("a new agent is told of other machines, and one with homes only of the machine that stores them", () => {
  assert.match(diskAdvice(4096, null), /set Max disk to 4 GiB or less, or pick another machine, or raise this machine's/);
  assert.match(diskAdvice(0, null), /its own cap; pick another machine/);
  assert.match(diskAdvice(4096, "first"), /set Max disk to 4 GiB or less, or raise the disk cap of first/);
  assert.doesNotMatch(diskAdvice(0, "first"), /another machine|Max disk/);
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

test("an agent on another machine is read where it is placed, and named by what it left here", () => {
  const left = { ...agent("a", false), tie: "home" as const, instances: 0 };
  const machines = [
    machine({ agents: [left] }),
    machine({ id: "mach_2", agents: [{ ...agent("a", false), instances: 3 }] }),
  ];
  assert.equal(agentInstanceCount(machines, "a"), 3);
  assert.equal(machineTieLabel(agent("a", false)), null);
  assert.equal(machineTieLabel(left), "on another machine, its home here");
  assert.equal(
    machineTieLabel({ tie: "container" }),
    "on another machine, a container still here",
  );
});

test("a machine is deleted once no agent is on it and it holds nothing of one, unless it is the last", () => {
  const left = { ...agent("a", false), tie: "home" as const, instances: 0 };
  const holds = "default still holds homes or containers of agents on another machine";
  assert.equal(
    machineDeleteBlocker(machine({ agents: [agent("a", false)] }), false),
    "default still has agents; move them first",
  );
  assert.equal(machineDeleteBlocker(machine({ agents: [left] }), false), holds);
  assert.equal(machineDeleteBlocker(machine({ hidden_agents: 1 }), false), holds);
  assert.equal(
    machineDeleteBlocker(machine(), true),
    "The organisation keeps at least one machine",
  );
  assert.equal(machineDeleteBlocker(machine(), false), null);
});
