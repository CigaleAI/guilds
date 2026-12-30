import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { newId } from "../../src/lib/ids.js";
import { asInstanceId } from "../../src/lib/instance-ids.js";
import { endedBeforeDaemon } from "../../src/sandbox/kill-order.js";
import {
  imageFingerprint,
  machinePool,
  machinePoolName,
  machineSpec,
  RuntimeOwnershipError,
  runtimeFits,
  runtimeLabels,
  type MachineSpec,
} from "../../src/sandbox/runtime.js";
import { SandboxPoolError } from "../../src/sandbox/sdk.js";
import type { SandboxLabels } from "../../src/sandbox/sdk.js";
import { deferred } from "../helpers/generation.js";
import { ENGINE_IMAGE, ENGINE_INSTALL, homeOf, runtimeOf, SandboxEngine, STANDARD } from "../helpers/sandbox-engine.js";

const KEY = { instanceId: runtimeOf("a_1").instanceId, machineId: "mach_1" };

test("a machine row is a pool of its tier's size, a custom one of its own", () => {
  assert.deepEqual(machineSpec({ id: "m", org_id: "o", box: "code", cpu: null, memory_mib: null }), {
    id: "m", orgId: "o", box: "code", cpu: 2, memoryMib: 4096,
  });
  assert.deepEqual(machinePool(machineSpec({ id: "m", org_id: "o", box: "custom", cpu: 1.5, memory_mib: 3072 }), "install_1"), {
    name: machinePoolName("install_1", "m"), cpu: 1.5, memoryMib: 3072, maxProcesses: 6144,
  });
  assert.equal(machinePool({ ...STANDARD, memoryMib: 1024 }, "install_1").maxProcesses, 4096, "a small machine keeps the least a pool allows");
});

test("a pool's name holds the machine's id, is the server's to take, and is another install's never", () => {
  const [install, copy, machine] = [newId("install"), newId("install"), newId("mach")];
  const name = machinePoolName(install, machine);
  assert.match(name, /^[A-Za-z0-9][A-Za-z0-9_]{0,63}$/);
  assert.ok(name.startsWith(`${machine}_`));
  assert.equal(machinePoolName(install, machine), name);
  assert.notEqual(machinePoolName(copy, machine), name);
});

test("a container's labels are label-safe, and one that differs in any but its creation is not the instance's", () => {
  const origin = { creation: "rt_1", image: `registry.example/agent-runtime@sha256:${"ab".repeat(32)}`, token: "t1", owner: { install_id: "install_1", host_id: "west" } };
  const labels = runtimeLabels(runtimeOf("a_1"), origin);
  assert.equal(labels.image, imageFingerprint(origin.image));
  for (const value of Object.values(labels)) {
    assert.match(value, /^[A-Za-z0-9_.-]{1,63}$/);
  }
  assert.equal(runtimeFits({ ...labels, creation: "rt_0" }, labels), true);
  const others = [
    runtimeLabels({ ...runtimeOf("a_1"), memoryMib: 4096 }, origin),
    runtimeLabels(runtimeOf("a_1", { ...STANDARD, memoryMib: 4096 }), origin),
    runtimeLabels({ ...runtimeOf("a_1"), browserLanguage: "fr-FR" }, origin),
    runtimeLabels(runtimeOf("a_1"), { ...origin, image: "agent-runtime:next" }),
    runtimeLabels(runtimeOf("a_1"), { ...origin, token: "t2" }),
    runtimeLabels(runtimeOf("a_1"), { ...origin, owner: { install_id: "install_1", host_id: "east" } }),
    runtimeLabels(runtimeOf("a_1"), { ...origin, owner: { install_id: "install_2", host_id: "west" } }),
  ];
  for (const other of others) {
    assert.equal(runtimeFits(other, labels), false);
  }
  assert.equal(runtimeFits(undefined, labels), false);
  const { creation: _creation, ...unnamed } = labels;
  assert.equal(runtimeFits(unnamed, labels), false, "one that names no creation could not be told from another");
  const left = runtimeLabels({ ...runtimeOf("a_1"), machine: { ...STANDARD, id: "mach_2", memoryMib: 8192 } }, origin);
  assert.equal(runtimeFits(left, labels), true, "one left in another machine's pool still fits, whatever that pool's size");
  assert.equal(runtimeFits({ ...left, pool: "mach_2" }, labels), false, "and not in a pool this install does not give that machine");
  const { pool: _pool, ...unpooled } = labels;
  assert.equal(runtimeFits(unpooled, labels), false, "nor does one that does not say its pool");
  assert.equal(runtimeFits({ ...left, memory: "4096Mi" }, labels), false, "and not once its own ceiling differs");
});

test("two instances on one machine get a container each, in the machine's pool, with their own home alone", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  const extra = "i_0123456789abcdef";
  await sandboxes.ensure(runtimeOf("a_1"), "rt_1");
  await sandboxes.ensure(runtimeOf(extra), "rt_2");
  assert.deepEqual(engine.containers.map((item) => item.id), ["a_1", extra]);
  for (const [index, instanceId] of ["a_1", extra].entries()) {
    const created = engine.created[index];
    assert.equal(created?.image, ENGINE_IMAGE);
    assert.deepEqual(created?.volumes, [
      { name: "home", host: { path: homeOf(sandboxes, "mach_1", instanceId) }, mountPath: `/home/${instanceId}`, readOnly: false },
    ]);
    assert.equal(existsSync(homeOf(sandboxes, "mach_1", instanceId)), true);
    assert.deepEqual(created?.resource, { cpu: "1", memory: "2048Mi" });
    assert.deepEqual(created?.entrypoint, ["sh", "-c", "echo 150 > /proc/self/oom_score_adj; exec tail -f /dev/null"]);
    assert.equal(created?.extensions["opensandbox.extensions.resource-pool"], machinePoolName(ENGINE_INSTALL, "mach_1"));
    assert.deepEqual(Object.keys(created?.env ?? {}), ["EXECD_ACCESS_TOKEN"], "no other secret reaches the container's environment");
  }
  assert.notEqual(engine.created[0]?.env.EXECD_ACCESS_TOKEN, engine.created[1]?.env.EXECD_ACCESS_TOKEN);
});

test("simultaneous starts of one instance, from two orchestrators, end in one container", async () => {
  const engine = new SandboxEngine();
  const [first, second] = [await engine.provider(), await engine.provider()];
  const started = await Promise.all([first.ensure(runtimeOf("a_1"), "rt_1"), second.ensure(runtimeOf("a_1"), "rt_2")]);
  assert.equal(engine.created.length, 1);
  assert.deepEqual(started.map(({ sandbox }) => sandbox.id), ["a_1", "a_1"]);
  assert.deepEqual(started.map(({ creation }) => creation), ["rt_1", "rt_1"], "both name the container that won");
});

test("a container another start is creating is waited for once it is listed, never killed", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  await sandboxes.ensure(runtimeOf("a_1"), "rt_1");
  const [container] = engine.containers;
  assert.ok(container);
  container.state = "Pending";
  engine.unlisted.add("a_1");
  assert.equal((await sandboxes.ensure(runtimeOf("a_1"), "rt_2")).creation, "rt_1");
  assert.deepEqual([engine.created.length, engine.killed], [1, []]);
});

test("a container left running is kept, and one of another size or that exited is replaced", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  await sandboxes.ensure(runtimeOf("a_1"), "rt_1");
  assert.equal((await sandboxes.ensure(runtimeOf("a_1"), "rt_2")).creation, "rt_1");
  assert.deepEqual(engine.killed, []);

  const larger: MachineSpec = { ...STANDARD, box: "code", cpu: 2, memoryMib: 4096 };
  assert.equal((await sandboxes.ensure(runtimeOf("a_1", larger), "rt_3")).creation, "rt_3");
  assert.deepEqual(engine.killed, ["a_1"]);

  for (const container of engine.containers) {
    container.state = "Terminated";
  }
  assert.equal(await sandboxes.connectRunning(KEY), null);
  assert.equal((await sandboxes.ensure(runtimeOf("a_1", larger), "rt_4")).creation, "rt_4");
  assert.equal(engine.containers.length, 1);
});

test("a container goes once its browser was asked, once, to close, and goes when that fails", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  const steps: string[] = [];
  engine.run = async (command, _options, id) => {
    if (command.includes("agent-browser-stop")) {
      steps.push(`${command} in ${id}`, `killed ${engine.killed.length}`);
    }
    return { exitCode: 0, logs: { stdout: [] } };
  };
  const browsing = { ...runtimeOf("a_1"), browserLanguage: "en-US" };
  const asked = [`${endedBeforeDaemon("/usr/local/bin/agent-browser-stop a_1")} in a_1`, "killed 0"];
  await sandboxes.ensure(browsing, "rt_1");
  engine.stuck.add("a_1");
  await assert.rejects(sandboxes.destroy(KEY), RuntimeOwnershipError);
  assert.deepEqual(steps, asked, "a kill that is repeated asks once");
  engine.stuck.clear();
  await sandboxes.destroy(KEY);

  // A replaced one, and one a reconciliation removes, are asked too.
  await sandboxes.ensure(browsing, "rt_2");
  [steps.length, engine.killed] = [0, []];
  await sandboxes.ensure({ ...browsing, browserLanguage: "fr-FR" }, "rt_3");
  assert.deepEqual(steps, asked);
  const [listed] = (await sandboxes.listContainers()).containers;
  assert.ok(listed);
  [steps.length, engine.killed] = [0, []];
  await sandboxes.removeContainer(listed);
  assert.deepEqual(steps, asked);

  // An exited one and one without a browser are not.
  steps.length = 0;
  await sandboxes.ensure(runtimeOf("a_1"), "rt_4");
  await sandboxes.destroy(KEY);
  await sandboxes.ensure(browsing, "rt_5");
  for (const container of engine.containers) container.state = "Terminated";
  await sandboxes.destroy(KEY);
  assert.deepEqual(steps, []);

  for (const answer of [{ exitCode: 127, logs: { stdout: [] } }, null]) {
    engine.run = async () => answer ?? Promise.reject(new Error("no answer"));
    await sandboxes.ensure(browsing, "rt_6");
    await sandboxes.destroy(KEY);
    assert.deepEqual(engine.containers, []);
  }
});

test("a create that asks less than a running container was created under leaves its pool as it is until that one goes", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  const poolMemory = () => engine.created.at(-1)?.extensions["opensandbox.extensions.resource-pool-memory-mib"];
  const large: MachineSpec = { ...STANDARD, box: "code", cpu: 2, memoryMib: 4096 };
  await sandboxes.ensure(runtimeOf("a_1", large), "rt_1");
  assert.equal(poolMemory(), "4096");
  await sandboxes.ensure(runtimeOf("a_2"), "rt_2");
  assert.equal(poolMemory(), "4096", "a_1 may be using it");
  for (const container of engine.containers) container.state = "Terminated";
  await sandboxes.ensure(runtimeOf("a_4"), "rt_4");
  assert.equal(poolMemory(), "2048", "one that ended uses nothing");
  await sandboxes.destroy(KEY);
  await sandboxes.ensure(runtimeOf("a_3"), "rt_3");
  assert.equal(poolMemory(), "2048");
});

test("a create that takes long leaves its machine's pool at the size of one asked after it, and holds up no other machine's", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  const poolSizes = () => engine.created.map(({ extensions }) => extensions["opensandbox.extensions.resource-pool-memory-mib"]);
  const [asked, gate] = [deferred<void>(), deferred<void>()];
  engine.creating = async (id) => {
    if (id === "a_1") {
      asked.resolve();
      await gate.promise;
    }
  };
  const early = sandboxes.ensure(runtimeOf("a_1"), "rt_1");
  await asked.promise;
  const large: MachineSpec = { ...STANDARD, box: "code", cpu: 2, memoryMib: 4096 };
  const late = sandboxes.ensure(runtimeOf("a_2", large), "rt_2");
  // The engine answers from memory: a create that waits for nothing is done by then.
  await setImmediate();
  await sandboxes.ensure(runtimeOf("a_3", { ...STANDARD, id: "mach_2" }), "rt_3");
  gate.resolve();
  await Promise.all([early, late]);
  assert.deepEqual(poolSizes(), ["2048", "2048", "4096"], "the pool of the first machine is last given its larger size");
});

test("a create that fails lets the next one of its machine through", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  engine.refusePools("no cgroup v2");
  await assert.rejects(sandboxes.ensure(runtimeOf("a_1"), "rt_1"), SandboxPoolError);
  engine.createRefusal = null;
  assert.equal((await sandboxes.ensure(runtimeOf("a_2"), "rt_2")).creation, "rt_2");
});

test("a container that is starting is waited for", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  await sandboxes.ensure(runtimeOf("a_1"), "rt_1");
  const [container] = engine.containers;
  assert.ok(container);
  container.state = "Pending";
  assert.equal((await sandboxes.ensure(runtimeOf("a_1"), "rt_2")).creation, "rt_1");
  assert.equal(engine.created.length, 1);
});

test("an instance whose container does not go starts nothing and says why", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  engine.containers = [{ id: "a_1", state: "Running", metadata: { instance_id: "a_1", machine_id: "mach_9" } }];
  engine.stuck.add("a_1");
  await assert.rejects(sandboxes.ensure(runtimeOf("a_1"), "rt_1"), (error: unknown) => {
    assert.ok(error instanceof RuntimeOwnershipError);
    assert.match(error.message, /instance a_1 is unavailable: its container does not stop/);
    return true;
  });
  await assert.rejects(sandboxes.destroy(KEY), RuntimeOwnershipError);
  assert.deepEqual(engine.created, []);
});

test("an identity held by a container with no label of the instance is not taken over", async () => {
  const engine = new SandboxEngine();
  engine.containers = [{ id: "a_1", state: "Running", metadata: {} }];
  await assert.rejects(
    (await engine.provider()).ensure(runtimeOf("a_1"), "rt_1"),
    /instance a_1 is unavailable: a container it does not recognise holds its identity/,
  );
  assert.deepEqual(engine.killed, []);
});

test("an identity held by another install's container is neither used, stopped, nor taken over", async () => {
  const engine = new SandboxEngine();
  await (await engine.provider({ installId: "install_2" })).ensure(runtimeOf("a_1"), "rt_1");
  const sandboxes = await engine.provider();
  for (const refused of [sandboxes.ensure(runtimeOf("a_1"), "rt_2"), sandboxes.connectRunning(KEY), sandboxes.destroy(KEY)]) {
    await assert.rejects(refused, (error: unknown) => {
      assert.ok(error instanceof RuntimeOwnershipError);
      assert.match(error.message, /a container of another install or worker holds its identity/);
      return true;
    });
  }
  assert.deepEqual([engine.created.length, engine.killed], [1, []]);
});

test("an instance starts only once no container serves the whole machine its home is stored under", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  const moved = { ...runtimeOf("a_1", { ...STANDARD, id: "mach_2" }), homeMachineId: "mach_1" };
  const shared = { id: "sbx_shared", state: "Running", metadata: { machine_id: "mach_1" } };
  engine.containers = [shared];
  engine.stuck.add("sbx_shared");
  await assert.rejects(sandboxes.ensure(moved, "rt_1"), /instance a_1 is unavailable: its container does not stop/);
  assert.deepEqual(engine.created, []);
  engine.stuck.clear();
  await sandboxes.ensure(moved, "rt_1");
  assert.deepEqual(engine.containers.map((item) => item.id), ["a_1"]);
});

test("a container of another install that mounts the machine's homes keeps the instance from starting", async () => {
  const engine = new SandboxEngine();
  engine.containers = [{ id: "sbx_shared", state: "Running", metadata: { machine_id: "mach_1", install_id: "install_2" } }];
  await assert.rejects(
    (await engine.provider()).ensure(runtimeOf("a_1"), "rt_1"),
    /a container of another install or worker mounts its home/,
  );
  assert.deepEqual([engine.created, engine.killed], [[], []]);
});

test("a create refused for the machine's pool names the machine and the reason", async () => {
  const engine = new SandboxEngine();
  engine.refusePools("cgroup.procs: permission denied");
  await assert.rejects((await engine.provider()).ensure(runtimeOf("a_1"), "rt_1"), (error: unknown) => {
    assert.ok(error instanceof SandboxPoolError);
    assert.match(error.message, /pool of machine mach_1 is not in place: cgroup\.procs: permission denied/);
    return true;
  });
});

test("the containers listed are this install's on its host and those that name no install, in every state", async () => {
  const engine = new SandboxEngine();
  engine.containers = [
    { id: "a_1", state: "Terminated", metadata: { instance_id: "a_1", machine_id: "mach_1", host_id: "west", install_id: ENGINE_INSTALL, creation: "rt_1" } },
    { id: "sbx_shared", state: "Running", metadata: { machine_id: "mach_1" } },
    { id: "a_2", state: "Running", metadata: { instance_id: "a_2", machine_id: "mach_2", host_id: "east" } },
    { id: "a_3", state: "Running", metadata: { instance_id: "a_3", machine_id: "mach_3", host_id: "west", install_id: "install_2" } },
    { id: "unrelated", state: "Running", metadata: {} },
  ];
  const sandboxes = await engine.provider({ hostId: "west" });
  const { containers: listed, unreadMachines } = await sandboxes.listContainers();
  assert.deepEqual(unreadMachines, []);
  assert.deepEqual(listed, [
    { sandboxId: "sbx_shared", hostId: "west", installId: null, workerGeneration: null, instanceId: null, machineId: "mach_1", creation: null, running: true },
    { sandboxId: "a_1", hostId: "west", installId: ENGINE_INSTALL, workerGeneration: null, instanceId: "a_1", machineId: "mach_1", creation: "rt_1", running: false },
  ]);
  assert.deepEqual(await sandboxes.listInstanceContainers(KEY), listed.filter((container) => container.instanceId === "a_1"));
  const other = { instanceId: asInstanceId("a_2"), machineId: "mach_2" };
  await assert.rejects(sandboxes.listInstanceContainers(other), RuntimeOwnershipError);
  for (const container of listed) {
    await sandboxes.removeContainer(container);
  }
  assert.deepEqual(engine.containers.map((item) => item.id), ["a_2", "a_3", "unrelated"]);
});

test("a worker leaves another worker's container alone, and makes no directory of its own", async () => {
  const engine = new SandboxEngine();
  const workspaceRoot = path.join((await engine.provider()).workspaceRoot, "unmounted");
  const worker = await engine.provider({ workspaceRoot, generation: "g2", hostId: "west" });
  await worker.ensure(runtimeOf("a_1"), "rt_1");
  assert.equal(existsSync(workspaceRoot), false);
  const [container] = engine.containers;
  assert.equal(container?.metadata.worker_generation, "g2");
  assert.equal(container.metadata.host_id, "west");
  container.metadata = { ...container.metadata, worker_generation: "g1" };
  for (const refused of [worker.ensure(runtimeOf("a_1"), "rt_2"), worker.connectRunning(KEY), worker.destroy(KEY)]) {
    await assert.rejects(refused, /a container of another install or worker holds its identity/);
  }
  assert.deepEqual(engine.killed, []);
  assert.deepEqual((await worker.listContainers()).containers, []);
});

/** What a container that takes another's sandbox id says instead of it, one identity label each. */
const REPLACEMENTS: readonly SandboxLabels[] = [
  { creation: "rt_next" }, { install_id: "install_2" }, { worker_generation: "g2" }, { host_id: "east" }, { machine_id: "mach_2" },
];

test("a listed container that was replaced since is not removed, whatever its replacement differs in", async () => {
  for (const labels of REPLACEMENTS) {
    const engine = new SandboxEngine();
    const sandboxes = await engine.provider({ hostId: "west", generation: "g1" });
    await sandboxes.ensure(runtimeOf("a_1"), "rt_1");
    const [listed] = (await sandboxes.listContainers()).containers;
    assert.ok(listed);
    engine.replace("a_1", labels);
    assert.equal(await sandboxes.removeContainer(listed), "replaced");
    assert.deepEqual([engine.containers.length, engine.killed], [1, []], JSON.stringify(labels));
  }
});

test("a listed container is removed, one already gone counts as removed, and one that names no instance is told by its machine", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  await sandboxes.ensure(runtimeOf("a_1"), "rt_1");
  engine.containers.push({ id: "sbx_shared", state: "Running", metadata: { machine_id: "mach_1" } });
  const { containers } = await sandboxes.listContainers();
  for (const expected of [["a_1", "sbx_shared"], []]) {
    assert.deepEqual(await Promise.all(containers.map((container) => sandboxes.removeContainer(container))), ["removed", "removed"]);
    assert.deepEqual(engine.killed.splice(0).sort(), expected);
  }
});

test("a container replaced while its browser closes is not killed for the one it replaced", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  await sandboxes.ensure({ ...runtimeOf("a_1"), browserLanguage: "en-US" }, "rt_1");
  engine.run = async () => {
    engine.replace("a_1", { install_id: "install_2" });
    return { exitCode: 0, logs: { stdout: [] } };
  };
  await assert.rejects(sandboxes.destroy(KEY), /a container of another install or worker holds its identity/);
  assert.deepEqual([engine.containers.length, engine.killed], [1, []]);
});

test("a container of another install that comes to serve the whole machine is not removed with this install's", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  engine.containers = [{ id: "sbx_shared", state: "Running", metadata: { machine_id: "mach_1" } }];
  engine.stuck.add("sbx_shared");
  const gate = deferred<void>();
  engine.killGate = gate.promise;
  const starting = assert.rejects(sandboxes.ensure(runtimeOf("a_1"), "rt_1"), /a container of another install or worker mounts its home/);
  while (engine.killing.length === 0) await setImmediate();
  engine.containers.push({ id: "sbx_other", state: "Running", metadata: { machine_id: "mach_1", install_id: "install_2" } });
  gate.resolve();
  await starting;
  assert.equal(engine.killing.includes("sbx_other"), false);
});

test("a container replaced while it is connected to is not the one a start answers with", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  await sandboxes.ensure(runtimeOf("a_1"), "rt_1");
  engine.connected = [];
  engine.connecting = () => {
    engine.connecting = () => undefined;
    engine.replace("a_1", { creation: "rt_2" });
  };
  assert.equal((await sandboxes.ensure(runtimeOf("a_1"), "rt_3")).creation, "rt_2");
  assert.equal(engine.connected.length, 2);
});

test("a running container replaced while it is connected to is not the one a connection answers with", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  await sandboxes.ensure(runtimeOf("a_1"), "rt_1");
  assert.equal((await sandboxes.connectRunning(KEY))?.creation, "rt_1");
  engine.connecting = () => engine.replace("a_1", { creation: "rt_2" });
  assert.equal(await sandboxes.connectRunning(KEY), null);
  assert.equal((await sandboxes.connectRunning(KEY))?.creation, "rt_2");
});

test("two installs with the same machines each size a pool of their own, whatever the other runs", async () => {
  const engine = new SandboxEngine();
  const large: MachineSpec = { ...STANDARD, box: "code", cpu: 2, memoryMib: 4096 };
  await (await engine.provider({ installId: "install_1" })).ensure(runtimeOf("a_1", large), "rt_1");
  await (await engine.provider({ installId: "install_2" })).ensure(runtimeOf("a_2"), "rt_2");
  const pools = engine.created.map(({ extensions }) => [
    extensions["opensandbox.extensions.resource-pool"], extensions["opensandbox.extensions.resource-pool-memory-mib"],
  ]);
  assert.deepEqual(pools, [[machinePoolName("install_1", "mach_1"), "4096"], [machinePoolName("install_2", "mach_1"), "2048"]]);
});

test("a container in a pool this install does not name is replaced at the instance's next start", async () => {
  const engine = new SandboxEngine();
  const sandboxes = await engine.provider();
  await sandboxes.ensure(runtimeOf("a_1"), "rt_1");
  engine.replace("a_1", { pool: "mach_1" });
  assert.equal(await sandboxes.fits(runtimeOf("a_1")), false);
  assert.equal((await sandboxes.ensure(runtimeOf("a_1"), "rt_2")).creation, "rt_2");
});
