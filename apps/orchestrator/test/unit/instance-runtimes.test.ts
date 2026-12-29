import assert from "node:assert/strict";
import { test } from "node:test";
import { AdmissionCoordinator } from "../../src/admission/coordinator.js";
import { ActiveGenerations, type InstanceRef } from "../../src/generation/active-generations.js";
import { InstanceRuntimes, startReconciling } from "../../src/generation/runtimes.js";
import { sleep } from "../../src/lib/event.js";
import { asInstanceId } from "../../src/lib/instance-ids.js";
import { OPEN_POLICY } from "../../src/policy/index.js";
import { SandboxError } from "../../src/sandbox/sdk.js";
import { FakeRuntimeRows } from "../helpers/containers.js";
import { agentRow, FakeSandboxes, QUIET_LIFECYCLE } from "../helpers/generation.js";
import { runtimeOf, SandboxEngine } from "../helpers/sandbox-engine.js";

const AGENT = agentRow();
const SEAT = { agentId: "a_1", instanceId: AGENT.instance_id, machineId: "mach_1" };
const CLAIM: InstanceRef = { agentId: "a_1", instanceId: "a_1", guildId: "guild_1" };

/** The instances' containers on `sandboxes`, over rows that a second set shares as after a restart. */
function runtimesOn(sandboxes: ConstructorParameters<typeof InstanceRuntimes>[0]["sandboxes"], idleTimeoutMs = 0, db = new FakeRuntimeRows()) {
  const generations = new ActiveGenerations(
    { ...QUIET_LIFECYCLE, getAgent: async () => AGENT, getOpenBlockingIssue: async () => null } as never,
    new AdmissionCoordinator(),
    OPEN_POLICY,
  );
  return { db, generations, runtimes: new InstanceRuntimes({ db, sandboxes, generations }, idleTimeoutMs) };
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

test("an instance on a host the list left out keeps its row, whether it answers or not", async () => {
  const sandboxes = new FakeSandboxes();
  const { db, runtimes } = runtimesOn(sandboxes);
  await runtimes.start(AGENT);
  sandboxes.listContainers = async () => [];
  await runtimes.reconcile();
  assert.equal(stateOf(db), "running");
  sandboxes.connectRunning = async () => {
    throw new SandboxError("host unreachable");
  };
  await runtimes.reconcile();
  assert.equal(stateOf(db), "running");
  assert.deepEqual(sandboxes.destroyed, []);
});

test("containers are reconciled again and again until it is stopped, past a pass that fails", async () => {
  let passes = 0;
  const stop = startReconciling({
    reconcile: async () => {
      passes += 1;
      if (passes === 1) {
        throw new SandboxError("provider unavailable");
      }
    },
  }, 5);
  while (passes < 3) await sleep(5);
  await stop();
  const stopped = passes;
  await sleep(30);
  assert.equal(passes, stopped);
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
