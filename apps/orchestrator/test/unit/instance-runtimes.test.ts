import assert from "node:assert/strict";
import { test } from "node:test";
import { AdmissionCoordinator } from "../../src/admission/coordinator.js";
import { ActiveGenerations, type InstanceRef } from "../../src/generation/active-generations.js";
import { InstanceRuntimes, startReconciling } from "../../src/generation/runtimes.js";
import { asInstanceId } from "../../src/lib/instance-ids.js";
import { OPEN_POLICY } from "../../src/policy/index.js";
import { SandboxError } from "../../src/sandbox/sdk.js";
import type { AgentRow } from "../../src/db/agents.js";
import { FakeRuntimeRows, QUIET_HOMES } from "../helpers/containers.js";
import { agentRow, deferred, FakeSandboxes, QUIET_LIFECYCLE } from "../helpers/generation.js";
import { runtimeOf, SandboxEngine } from "../helpers/sandbox-engine.js";
import { until } from "../helpers/until.js";

const AGENT = agentRow();
const SEAT = { agentId: "a_1", instanceId: AGENT.instance_id, machineId: "mach_1" };
const CLAIM: InstanceRef = { agentId: "a_1", instanceId: "a_1", guildId: "guild_1" };

/** The rows of instances whose agents are read as `agents` has them now, by instance id. */
class InstanceRows extends FakeRuntimeRows {
  agents = new Map<string, AgentRow>([["a_1", AGENT]]);

  async getAgent(_agentId: string, instanceId?: string | null): Promise<AgentRow | null> {
    return this.agents.get(instanceId ?? "") ?? null;
  }
}

/** The instances' containers on `sandboxes`, over rows that a second set shares as after a restart. */
function runtimesOn(sandboxes: ConstructorParameters<typeof InstanceRuntimes>[0]["sandboxes"], idleTimeoutMs = 0, db = new InstanceRows()) {
  const generations = new ActiveGenerations(
    { ...QUIET_LIFECYCLE, getAgent: async () => AGENT, getOpenBlockingIssue: async () => null } as never,
    new AdmissionCoordinator(),
    OPEN_POLICY,
  );
  return { db, generations, runtimes: new InstanceRuntimes({ db, sandboxes, generations, homes: QUIET_HOMES }, idleTimeoutMs) };
}

const stateOf = (db: FakeRuntimeRows) => db.runtimes.get("a_1")?.state ?? "stopped";

test("an instance is recorded starting before its container is created, running after, and has no row once stopped", async () => {
  const sandboxes = new FakeSandboxes();
  const { db, runtimes } = runtimesOn(sandboxes);
  const seen: string[] = [];
  const ensure = sandboxes.ensure.bind(sandboxes);
  sandboxes.ensure = async (...args) => {
    seen.push(stateOf(db));
    return ensure(...args);
  };
  const destroy = sandboxes.destroy.bind(sandboxes);
  sandboxes.destroy = async (key) => {
    seen.push(stateOf(db));
    return destroy(key);
  };
  await runtimes.start(AGENT);
  seen.push(stateOf(db));
  assert.equal(await runtimes.stop(SEAT), null);
  seen.push(stateOf(db));
  assert.deepEqual(seen, ["starting", "running", "stopping", "stopped"]);
  assert.equal(await runtimes.connect(AGENT), null);
});

test("a start that fails leaves the instance unknown, and its next start settles it", async () => {
  const engine = new SandboxEngine();
  const { db, runtimes } = runtimesOn(await engine.provider());
  engine.refusePools("no cgroup");
  await assert.rejects(runtimes.start(AGENT), /pool of machine mach_1 is not in place: no cgroup/);
  assert.equal(stateOf(db), "unknown");
  engine.createRefusal = null;
  await runtimes.start(AGENT);
  assert.equal(stateOf(db), "running");
});

test("starts of one instance at once share one container", async () => {
  const engine = new SandboxEngine();
  const { runtimes } = runtimesOn(await engine.provider());
  await Promise.all([runtimes.start(AGENT), runtimes.start(AGENT), runtimes.start(AGENT)]);
  assert.equal(engine.created.length, 1);
});

test("a crash between the create and its answer is settled to the one container it made", async () => {
  const engine = new SandboxEngine();
  const provider = await engine.provider();
  const { db } = runtimesOn(provider);
  // What the process that died left: the row it wrote first, and the container the server made.
  await db.saveRuntime({ instance_id: AGENT.instance_id, machine_id: "mach_1", state: "starting", creation: "rt_1" });
  await provider.ensure(runtimeOf("a_1"), "rt_1");

  const restarted = runtimesOn(await engine.provider(), 60_000, db);
  await restarted.runtimes.reconcile();
  assert.deepEqual([stateOf(db), engine.containers.length, engine.killed], ["running", 1, []]);
  assert.ok(restarted.runtimes.idle.has("a_1"), "it counts down to its idle stop");
  await restarted.runtimes.start(AGENT);
  assert.equal(engine.created.length, 1);
  restarted.runtimes.cancelTimers();
});

test("a crash before the create leaves a row that is settled as stopped", async () => {
  const engine = new SandboxEngine();
  const { db, runtimes } = runtimesOn(await engine.provider());
  await db.saveRuntime({ instance_id: AGENT.instance_id, machine_id: "mach_1", state: "starting", creation: "rt_1" });
  await runtimes.reconcile();
  assert.equal(stateOf(db), "stopped");
});

test("reconciliation removes shared, exited, unrecorded and half-stopped containers, and keeps a recorded one", async () => {
  const sandboxes = new FakeSandboxes();
  const { db, runtimes } = runtimesOn(sandboxes);
  const row = { machine_id: "mach_1", creation: "rt_left" };
  sandboxes.leave(null, { sandboxId: "sbx_shared" });
  sandboxes.leave("a_1");
  await db.saveRuntime({ ...row, instance_id: asInstanceId("a_1"), state: "running" });
  sandboxes.leave("a_exited", { running: false });
  await db.saveRuntime({ ...row, instance_id: asInstanceId("a_exited"), state: "running" });
  sandboxes.leave("a_stopping");
  await db.saveRuntime({ ...row, instance_id: asInstanceId("a_stopping"), state: "stopping" });
  sandboxes.leave("a_other", { creation: "rt_other" });
  await db.saveRuntime({ ...row, instance_id: asInstanceId("a_other"), state: "running" });
  sandboxes.leave("a_unrecorded");
  await runtimes.reconcile();
  assert.deepEqual(sandboxes.running, ["a_1"]);
  assert.deepEqual([...db.runtimes.keys()], ["a_1"]);
  assert.equal(sandboxes.containers.length, 1);
});

test("a container the listing of a pass leaves out keeps running, its row as it was, whether its instance generates or not", async () => {
  const sandboxes = new FakeSandboxes();
  const { db, generations, runtimes } = runtimesOn(sandboxes);
  await runtimes.start(AGENT);
  const row = db.runtimes.get("a_1");
  sandboxes.missed = ["a_1"];
  await runtimes.reconcile();
  assert.deepEqual([sandboxes.running, sandboxes.destroyed, db.runtimes.get("a_1")], [["a_1"], [], row]);
  assert.ok(generations.claim([CLAIM], "r_1"));
  await runtimes.reconcile();
  assert.deepEqual([sandboxes.running, sandboxes.destroyed, db.runtimes.get("a_1")], [["a_1"], [], row]);
});

test("settling an instance removes every container but the running one its row records", async () => {
  const sandboxes = new FakeSandboxes();
  const { db, runtimes } = runtimesOn(sandboxes);
  await runtimes.start(AGENT);
  sandboxes.leave("a_1", { sandboxId: "sbx_other", creation: "rt_other" });
  await runtimes.reconcile();
  assert.deepEqual([sandboxes.containers.length, sandboxes.destroyed, stateOf(db)], [1, ["sbx_other"], "running"]);
});

test("a container the pass listed that the row's machine does not hold is removed with the others", async () => {
  const sandboxes = new FakeSandboxes();
  const { db, runtimes } = runtimesOn(sandboxes);
  sandboxes.leave("a_1", { creation: "rt_old" });
  await db.saveRuntime({ instance_id: AGENT.instance_id, machine_id: "mach_2", state: "starting", creation: "rt_next" });
  sandboxes.listInstanceContainers = async () => [];
  await runtimes.reconcile();
  assert.deepEqual([sandboxes.containers.length, sandboxes.destroyed.length, stateOf(db)], [0, 1, "stopped"]);
});

test("an instance whose container cannot be read again is left as it was", async () => {
  const sandboxes = new FakeSandboxes();
  const { db, runtimes } = runtimesOn(sandboxes);
  await runtimes.start(AGENT);
  sandboxes.missed = ["a_1"];
  sandboxes.listInstanceContainers = async () => {
    throw new SandboxError("host unreachable");
  };
  await runtimes.reconcile();
  assert.deepEqual([sandboxes.running, stateOf(db)], [["a_1"], "running"]);
});

test("a container that takes a settled one's place meanwhile is left for the next reconciliation", async () => {
  const sandboxes = new FakeSandboxes();
  const { db, runtimes } = runtimesOn(sandboxes);
  sandboxes.leave("a_1", { creation: "rt_old" });
  await db.saveRuntime({ instance_id: AGENT.instance_id, machine_id: "mach_1", state: "unknown", creation: "rt_next" });
  const list = sandboxes.listInstanceContainers.bind(sandboxes);
  sandboxes.listInstanceContainers = async (key) => {
    const held = await list(key);
    sandboxes.containers = [];
    sandboxes.leave("a_1", { creation: "rt_next" });
    return held;
  };
  await runtimes.reconcile();
  assert.deepEqual([sandboxes.destroyed, stateOf(db)], [[], "unknown"]);
  sandboxes.listInstanceContainers = list;
  await runtimes.reconcile();
  assert.deepEqual([sandboxes.destroyed, stateOf(db)], [[], "running"]);
});

test("two installs on one engine each reconcile their own containers alone", async () => {
  const engine = new SandboxEngine();
  const first = runtimesOn(await engine.provider({ installId: "install_1" }));
  const second = runtimesOn(await engine.provider({ installId: "install_2" }));
  second.db.machineIds = ["mach_9"];
  const other = agentRow({ id: "a_9", instance_id: asInstanceId("a_9"), machine_id: "mach_9", home_machine_id: "mach_9" });
  await first.runtimes.start(AGENT);
  await second.runtimes.start(other);
  await first.runtimes.reconcile();
  await second.runtimes.reconcile();
  assert.deepEqual([engine.containers.map((item) => item.id), engine.killed], [["a_1", "a_9"], []]);
  assert.deepEqual([[...first.db.runtimes.keys()], [...second.db.runtimes.keys()]], [["a_1"], ["a_9"]]);
});

test("a container that names no install is removed when its machine is this install's, and left alone otherwise", async () => {
  const engine = new SandboxEngine();
  engine.containers = [
    { id: "sbx_ours", state: "Running", metadata: { machine_id: "mach_1" } },
    { id: "sbx_theirs", state: "Running", metadata: { machine_id: "mach_9" } },
    { id: "a_theirs", state: "Running", metadata: { machine_id: "mach_9", instance_id: "a_theirs" } },
  ];
  await runtimesOn(await engine.provider()).runtimes.reconcile();
  assert.deepEqual(engine.containers.map((item) => item.id), ["sbx_theirs", "a_theirs"]);
});

test("a machine whose own container is not removed counts as not read until a pass removes it", async (t) => {
  const sandboxes = new FakeSandboxes();
  sandboxes.leave(null, { machineId: "mach_1" });
  const { runtimes } = runtimesOn(sandboxes);
  const removal = t.mock.method(sandboxes, "removeContainer", async () => {
    throw new SandboxError("host unreachable");
  });
  await assert.rejects(runtimes.reconcile(), /host unreachable/);
  assert.equal(runtimes.isUnread("mach_1"), true);

  removal.mock.restore();
  await runtimes.reconcile();
  assert.deepEqual([runtimes.isUnread("mach_1"), sandboxes.containers], [false, []]);
});

test("an instance on a host that was not read keeps its row, whatever its state", async () => {
  const sandboxes = new FakeSandboxes();
  sandboxes.unreadMachines = ["mach_1"];
  let asked = 0;
  const unreachable = async () => {
    asked += 1;
    throw new SandboxError("host unreachable");
  };
  sandboxes.connectRunning = unreachable;
  sandboxes.destroy = unreachable;
  const { db, runtimes } = runtimesOn(sandboxes);
  for (const state of ["starting", "running", "stopping", "unknown"] as const) {
    const row = { instance_id: AGENT.instance_id, machine_id: "mach_1", state, creation: "rt_1" };
    await db.saveRuntime(row);
    await runtimes.reconcile();
    assert.deepEqual(db.runtimes.get("a_1"), { ...row, agent_id: "a_1", memory_kills: 0, retired: false });
  }
  assert.equal(asked, 0);
});

/** Rows of `count` instances on mach_1 whose start was cut off. */
async function cutOffStarts(db: FakeRuntimeRows, count: number): Promise<string[]> {
  const ids = Array.from({ length: count }, (_, index) => asInstanceId(`a_${index + 1}`));
  for (const instanceId of ids) {
    await db.saveRuntime({ instance_id: instanceId, machine_id: "mach_1", state: "unknown", creation: `rt_${instanceId}` });
  }
  return ids;
}

test("a pass lists the containers once, however many instances it settles or leaves on a host it could not read", async () => {
  const sandboxes = new FakeSandboxes();
  sandboxes.unreadMachines = ["mach_1"];
  const { db, runtimes } = runtimesOn(sandboxes);
  const ids = await cutOffStarts(db, 30);
  await runtimes.reconcile();
  await runtimes.stopAllOutdated();
  assert.deepEqual([sandboxes.listings, [...db.runtimes.keys()]], [1, ids]);

  sandboxes.unreadMachines = [];
  sandboxes.leave("a_1", { creation: "rt_a_1" });
  sandboxes.leave("a_2", { creation: "rt_other" });
  await runtimes.reconcile();
  await runtimes.stopAllOutdated();
  assert.deepEqual([sandboxes.listings, [...db.runtimes.keys()], sandboxes.running], [2, ["a_1"], ["a_1"]]);
  assert.equal(stateOf(db), "running");
});

test("an instance that starts or stops after the containers were listed is settled on what it has since", async () => {
  const sandboxes = new FakeSandboxes();
  const { db, runtimes } = runtimesOn(sandboxes);
  await cutOffStarts(db, 1);
  const list = sandboxes.listContainers.bind(sandboxes);
  sandboxes.listContainers = async () => {
    const listing = await list();
    await runtimes.start(AGENT);
    return listing;
  };
  await runtimes.reconcile();
  assert.deepEqual([stateOf(db), sandboxes.running, sandboxes.destroyed], ["running", ["a_1"], []]);

  sandboxes.listContainers = async () => {
    const listing = await list();
    assert.equal(await runtimes.stop(SEAT), null);
    return listing;
  };
  await db.saveRuntime({ instance_id: AGENT.instance_id, machine_id: "mach_1", state: "unknown", creation: "rt_seen" });
  await runtimes.reconcile();
  assert.deepEqual([stateOf(db), sandboxes.running, sandboxes.destroyed], ["stopped", [], ["a_1"]]);
});

test("a pass whose containers cannot be listed at all fails, and settles nothing", async () => {
  const sandboxes = new FakeSandboxes();
  const { db, runtimes } = runtimesOn(sandboxes);
  const ids = await cutOffStarts(db, 2);
  sandboxes.listContainers = async () => {
    throw new SandboxError("server unreachable");
  };
  await assert.rejects(runtimes.reconcile(), /server unreachable/);
  assert.deepEqual([...db.runtimes.keys()], ids);
});

test("an instance whose host is gone for good is stopped, its container gone with the host", async () => {
  const sandboxes = new FakeSandboxes();
  const { db, runtimes } = runtimesOn(sandboxes);
  await runtimes.start(AGENT);
  sandboxes.containers = [];
  await runtimes.reconcile();
  assert.equal(stateOf(db), "stopped");
});

test("an agent that changed machine keeps its container while it fits, and gets one of its new size when it does not", async () => {
  const engine = new SandboxEngine();
  const { db, runtimes } = runtimesOn(await engine.provider());
  await runtimes.start(AGENT);
  await runtimes.start(agentRow({ machine_id: "mach_2", machine_box: "code" }));
  assert.deepEqual([engine.created.length, db.runtimes.get("a_1")?.machine_id], [1, "mach_1"]);
  // A subscription agent's ceiling is that of a code machine.
  const config = { ...AGENT.config, model: null, harness: "codex" as const };
  await runtimes.start(agentRow({ machine_id: "mach_2", machine_box: "code", config }));
  assert.deepEqual(engine.created.map((created) => [created.metadata.machine_id, created.resource.memory]), [
    ["mach_1", "2048Mi"], ["mach_2", "4096Mi"],
  ]);
  assert.equal(db.runtimes.get("a_1")?.machine_id, "mach_2");
});

test("a start that makes a container records a creation of its own first, and one that keeps it changes nothing", async () => {
  const engine = new SandboxEngine();
  const { db, runtimes } = runtimesOn(await engine.provider());
  await runtimes.start(AGENT);
  const first = db.runtimes.get("a_1");
  await runtimes.start(AGENT);
  assert.deepEqual(db.runtimes.get("a_1"), first);
  const seen: Array<string | undefined> = [];
  const save = db.saveRuntime.bind(db);
  db.saveRuntime = async (row) => {
    seen.push(`${row.state} ${row.creation}`);
    return save(row);
  };
  await runtimes.start(agentRow({ machine_box: "code" }));
  const creation = engine.created.at(-1)?.metadata.creation;
  assert.notEqual(creation, first?.creation);
  assert.deepEqual(seen, [`starting ${creation}`, `running ${creation}`]);
});

test("a container that goes while a start looks at it is replaced by one of a creation of its own, recorded first", async () => {
  const engine = new SandboxEngine();
  const provider = await engine.provider();
  const { db, runtimes } = runtimesOn(provider);
  await runtimes.start(AGENT);
  const [listed] = (await provider.listContainers()).containers;
  assert.ok(listed);
  const fits = provider.fits.bind(provider);
  provider.fits = async (spec) => {
    const answer = await fits(spec);
    engine.containers = [];
    return answer;
  };
  const recorded: string[] = [];
  const ensure = provider.ensure.bind(provider);
  provider.ensure = async (spec, creation) => {
    recorded.push(`${db.runtimes.get("a_1")?.state} ${db.runtimes.get("a_1")?.creation === creation}`);
    return ensure(spec, creation);
  };
  await runtimes.start(AGENT);
  assert.deepEqual([recorded, engine.created.length], [["starting true"], 2]);
  assert.notEqual(engine.created[1]?.metadata.creation, listed.creation);
  assert.equal(db.runtimes.get("a_1")?.creation, engine.created[1]?.metadata.creation);
  assert.equal(await provider.removeContainer(listed), "replaced");
  assert.equal(engine.containers.length, 1, "removing the one listed before leaves its replacement");
});

test("a retired container stays so across restarts and states, and only one of a new creation is not", async () => {
  const sandboxes = new FakeSandboxes();
  const { db, runtimes } = runtimesOn(sandboxes);
  await runtimes.start(AGENT);
  await db.retireRuntime(AGENT.instance_id);
  const row = db.runtimes.get("a_1");
  assert.ok(row);
  await db.saveRuntime({ ...row, state: "unknown" });
  await runtimesOn(sandboxes, 0, db).runtimes.reconcile();
  assert.deepEqual([stateOf(db), db.runtimes.get("a_1")?.retired], ["running", true]);
  const failing = sandboxes.destroy.bind(sandboxes);
  sandboxes.destroy = async () => {
    throw new SandboxError("host unreachable");
  };
  await assert.rejects(runtimes.start(AGENT), /host unreachable/);
  assert.equal(db.runtimes.get("a_1")?.retired, true, "a removal that did not go through leaves it retired");
  sandboxes.destroy = failing;
  await runtimes.start(AGENT);
  assert.deepEqual([stateOf(db), db.runtimes.get("a_1")?.retired, sandboxes.destroyed], ["running", false, ["a_1"]]);
});

test("a container that takes the place of the one a start looks at is used under its own creation", async () => {
  const engine = new SandboxEngine();
  const provider = await engine.provider();
  const { db, runtimes } = runtimesOn(provider);
  await runtimes.start(AGENT);
  const fits = provider.fits.bind(provider);
  provider.fits = async (spec) => {
    const answer = await fits(spec);
    engine.replace("a_1", { creation: "rt_elsewhere" });
    return answer;
  };
  await runtimes.start(AGENT);
  assert.deepEqual([db.runtimes.get("a_1")?.state, db.runtimes.get("a_1")?.creation, engine.created.length], ["running", "rt_elsewhere", 1]);
});

test("no two containers of an instance have one creation, whatever its starts come to", async () => {
  const engine = new SandboxEngine();
  const { db, runtimes } = runtimesOn(await engine.provider());
  await runtimes.start(AGENT);
  // It exited, and a create failed after that.
  engine.containers = [];
  engine.refusePools("no cgroup");
  await assert.rejects(runtimes.start(AGENT));
  engine.createRefusal = null;
  await runtimes.start(AGENT);
  // An agent's change replaces it while idle.
  db.agents.set("a_1", agentRow({ machine_box: "code" }));
  await runtimes.replaceInstance(AGENT.instance_id);
  await runtimes.start(agentRow({ machine_box: "code" }));
  // A start was cut off before its create.
  engine.containers = [];
  await db.saveRuntime({ instance_id: AGENT.instance_id, machine_id: "mach_1", state: "starting", creation: "rt_cut_off" });
  await runtimes.start(agentRow({ machine_box: "code" }));
  const creations = engine.created.map((created) => created.metadata.creation);
  assert.deepEqual([creations.length, new Set(creations).size, creations.includes("rt_cut_off")], [4, 4, false]);
});

test("a running container that cannot be reached leaves the instance unknown, its container kept", async () => {
  const sandboxes = new FakeSandboxes();
  const { db, runtimes } = runtimesOn(sandboxes);
  await runtimes.start(AGENT);
  const creation = db.runtimes.get("a_1")?.creation;
  const connect = sandboxes.connectRunning.bind(sandboxes);
  sandboxes.connectRunning = async () => {
    throw new SandboxError("host unreachable");
  };
  await assert.rejects(runtimes.start(AGENT), /host unreachable/);
  assert.deepEqual([stateOf(db), db.runtimes.get("a_1")?.creation], ["unknown", creation]);
  sandboxes.connectRunning = connect;
  await runtimes.reconcile();
  assert.deepEqual([stateOf(db), sandboxes.destroyed], ["running", []]);
});

test("a change that lands while a busy instance starts replaces its container once its generation ends", async () => {
  const engine = new SandboxEngine();
  const provider = await engine.provider();
  const { db, generations, runtimes } = runtimesOn(provider);
  const claim = generations.claim([CLAIM], "r_1");
  assert.ok(claim);
  const [entered, gate] = [deferred<void>(), deferred<void>()];
  const ensure = provider.ensure.bind(provider);
  provider.ensure = async (...args) => {
    entered.resolve();
    await gate.promise;
    return ensure(...args);
  };
  const starting = runtimes.start(AGENT);
  await entered.promise;
  db.agents.set("a_1", agentRow({ config: { ...AGENT.config, browser: true, browser_language: "fr-FR" } }));
  const changing = runtimes.replace({ agentId: "a_1" });
  gate.resolve();
  await Promise.all([starting, changing]);
  assert.equal(engine.containers.length, 1, "it still generates");
  generations.release(claim);
  runtimes.release("a_1", "a_1");
  await until("no container is left", () => engine.containers.length === 0);
});

test("a container that no longer fits its instance stops once idle, after a restart too", async () => {
  const engine = new SandboxEngine();
  const { db, runtimes } = runtimesOn(await engine.provider());
  await runtimes.start(AGENT);
  const restarted = runtimesOn(await engine.provider(), 0, db).runtimes;
  await restarted.reconcile();
  await restarted.stopAllOutdated();
  assert.equal(engine.containers.length, 1);
  db.agents.set("a_1", agentRow({ config: { ...AGENT.config, browser_optimized: true } }));
  await restarted.stopAllOutdated();
  assert.equal(engine.containers.length, 1, "a setting no container is made from stops nothing");
  db.agents.set("a_1", agentRow({ config: { ...AGENT.config, browser: true } }));
  await restarted.stopAllOutdated();
  assert.deepEqual([engine.containers, stateOf(db)], [[], "stopped"]);

  await restarted.start(AGENT);
  await runtimesOn(await engine.provider({ image: "agent-runtime:next" }), 0, db).runtimes.stopAllOutdated();
  assert.deepEqual(engine.containers, [], "the image changed");
});

test("containers are reconciled again and again until it is stopped, past a pass that fails", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  /** Lets the interval pass, and the pass it starts end. */
  const interval = async (): Promise<void> => {
    t.mock.timers.tick(5);
    await new Promise((resolve) => setImmediate(resolve));
  };
  let passes = 0;
  const stop = startReconciling(async () => {
    passes += 1;
    if (passes === 1) {
      throw new SandboxError("provider unavailable");
    }
  }, 5);
  await interval();
  await interval();
  await interval();
  assert.equal(passes, 3);
  await stop();
  await interval();
  assert.equal(passes, 3);
});

test("an instance stops after its idle timeout alone, its Chrome with it", async () => {
  const sandboxes = new FakeSandboxes();
  const { runtimes } = runtimesOn(sandboxes, 20);
  const other = agentRow({ id: "a_2", instance_id: asInstanceId("a_2") });
  await runtimes.start(AGENT);
  await runtimes.start(other);
  runtimes.release("a_1", "a_1");
  await runtimes.idle.get("a_1")?.promise;
  assert.deepEqual(sandboxes.running, ["a_2"]);
  assert.equal(runtimes.idle.has("a_1"), false);
});

test("a stop waits for the size of the home no longer than a measure has, a container that does not answer included", async () => {
  const sandboxes = new FakeSandboxes();
  const { db, generations } = runtimesOn(sandboxes);
  const runtimes = new InstanceRuntimes({ db, sandboxes, generations, homes: QUIET_HOMES }, 0, 20);
  await runtimes.start(AGENT);
  sandboxes.connectRunning = () => new Promise(() => undefined);
  const failure = await runtimes.measureHome(AGENT.instance_id);
  assert.deepEqual([failure?.fields.operation, String(failure?.error)], ["workspace.measure", "TimeoutError: the measure of a home took more than 0.02 seconds"]);
  assert.equal(await runtimes.stop(SEAT), null);
  assert.deepEqual(sandboxes.running, []);
});

test("a claim keeps an instance up past the idle stop it was counting down to", async () => {
  const sandboxes = new FakeSandboxes();
  const { runtimes, generations } = runtimesOn(sandboxes, 20);
  await runtimes.start(AGENT);
  runtimes.release("a_1", "a_1");
  const claim = generations.claim([CLAIM], "r_1");
  assert.ok(claim);
  await runtimes.idle.get("a_1")?.promise;
  assert.deepEqual(sandboxes.running, ["a_1"]);
});
