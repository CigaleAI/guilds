import assert from "node:assert/strict";
import { test } from "node:test";
import { AdmissionCoordinator } from "../../src/admission/coordinator.js";
import type { AgentRow } from "../../src/db/agents.js";
import { ActiveGenerations, type InstanceRef } from "../../src/generation/active-generations.js";
import type { RunGeneration } from "../../src/generation/events.js";
import { memoryKillCause, MemoryPressure } from "../../src/generation/memory-pressure.js";
import { InstanceRuntimes } from "../../src/generation/runtimes.js";
import { asInstanceId, type InstanceId } from "../../src/lib/instance-ids.js";
import { within } from "../../src/lib/within.js";
import { OPEN_POLICY } from "../../src/policy/index.js";
import { SandboxError } from "../../src/sandbox/sdk.js";
import { FakeRuntimeRows, QUIET_HOMES } from "../helpers/containers.js";
import { agentRow, deferred, QUIET_LIFECYCLE } from "../helpers/generation.js";
import { SandboxEngine } from "../helpers/sandbox-engine.js";

const AGENT = agentRow();
const INSTANCE = AGENT.instance_id;
const CLAIM: InstanceRef = { agentId: "a_1", instanceId: "a_1", guildId: "guild_1" };
const TURN: RunGeneration = { runId: "r_1", generation: 3, log: { run_id: "r_1" } };
const OWN = "a process of this agent was stopped for memory: the instance reached its 2 GiB ceiling";
const POOL = "a process of this agent was stopped for memory: its machine default reached its limit (the instance held at most 1 GiB of its 2 GiB)";

/** The rows of instances of agents alike but for their ids. */
class Rows extends FakeRuntimeRows {
  async getAgent(agentId: string, instanceId?: InstanceId | null): Promise<AgentRow> {
    return agentRow({ id: agentId, instance_id: instanceId ?? asInstanceId(agentId) });
  }
}

/** Memory pressure on the containers of `engine`, over rows a second set shares as after a restart, and what it showed on runs. */
async function pressureOn(engine: SandboxEngine, db = new Rows()) {
  const generations = new ActiveGenerations(
    { ...QUIET_LIFECYCLE, getAgent: async () => AGENT, getOpenBlockingIssue: async () => null } as never,
    new AdmissionCoordinator(),
    OPEN_POLICY,
  );
  const sandboxes = await engine.provider();
  const runtimes = new InstanceRuntimes({ db, sandboxes, generations, homes: QUIET_HOMES }, 60_000);
  const shown: string[][] = [];
  const events = {
    async recordError(turn: RunGeneration, operation: string, cause: unknown) {
      shown.push([turn.runId, String(turn.generation), operation, cause instanceof Error ? cause.message : ""]);
    },
  };
  return { db, generations, sandboxes, runtimes, shown, memory: new MemoryPressure({ db, sandboxes, runtimes, events }) };
}

test("a process ended for memory is shown once, on the turn its container last ran", async () => {
  const engine = new SandboxEngine();
  const { generations, runtimes, memory, shown } = await pressureOn(engine);
  generations.claim([CLAIM], "r_1");
  await runtimes.start(AGENT);
  await memory.followTurn(INSTANCE, TURN);
  assert.equal(await memory.check(INSTANCE), null);
  assert.deepEqual(shown, []);
  engine.endProcess("a_1", "ceiling");
  await Promise.all([memory.check(INSTANCE), memory.check(INSTANCE)]);
  await memory.check(INSTANCE);
  assert.deepEqual(shown, [["r_1", "3", "memory.full", OWN]]);
  engine.endProcess("a_1", "ceiling");
  await memory.checkRunning();
  assert.equal(shown.length, 2, "one ended after that is shown too");
});

test("processes ended in a container a start is replacing are not counted in the new one", async () => {
  const engine = new SandboxEngine();
  const { db, generations, runtimes, memory, shown } = await pressureOn(engine);
  generations.claim([CLAIM], "r_1");
  await runtimes.start(AGENT);
  engine.endProcess("a_1", "ceiling");
  const [entered, gate] = [deferred<void>(), deferred<void>()];
  engine.killGate = gate.promise;
  engine.killAsked = entered.resolve;
  const starting = runtimes.start(agentRow({ machine_box: "code" }));
  await entered.promise;
  await memory.followTurn(INSTANCE, TURN);
  assert.deepEqual([await memory.check(INSTANCE), await memory.claimKill(INSTANCE)], [null, null]);
  const replacing = db.runtimes.get("a_1");
  assert.deepEqual([replacing?.state, replacing?.memory_kills, shown], ["starting", 0, []]);
  gate.resolve();
  await starting;
  engine.endProcess("a_1", "ceiling");
  await memory.check(INSTANCE);
  assert.equal(shown.length, 1, "the new container's own first one is shown");
});

test("a container of another creation than the one on record counts for none", async () => {
  const engine = new SandboxEngine();
  const { db, runtimes, memory, shown } = await pressureOn(engine);
  await runtimes.start(AGENT);
  engine.endProcess("a_1", "ceiling");
  await db.saveRuntime({ instance_id: INSTANCE, machine_id: "mach_1", state: "running", creation: "rt_next" });
  await memory.check(INSTANCE);
  assert.deepEqual([db.runtimes.get("a_1")?.memory_kills, shown], [0, []]);
});

test("a container that did not reach its own ceiling names the machine whose limit was reached", async () => {
  const engine = new SandboxEngine();
  const { runtimes, memory, shown } = await pressureOn(engine);
  await runtimes.start(AGENT);
  await memory.followTurn(INSTANCE, TURN);
  engine.endProcess("a_1", "pool");
  await memory.checkRunning();
  assert.deepEqual(shown.map((entry) => entry[3]), [POOL]);
  const unread = { kills: 1, ceilingHits: 0, ceilingMib: 512, peakMib: null };
  assert.equal(memoryKillCause({ memory: unread, machineName: "build" }), "its machine build reached its limit");
});

test("an idle instance is stopped with those that no longer fit, and one that generates runs on until its generation ends", async () => {
  const engine = new SandboxEngine();
  const { db, generations, runtimes, memory } = await pressureOn(engine);
  await runtimes.start(AGENT);
  engine.endProcess("a_1", "ceiling");
  await memory.checkRunning();
  await runtimes.stopAllOutdated();
  assert.deepEqual([engine.containers.length, db.runtimes.size], [0, 0]);

  generations.claim([CLAIM], "r_1");
  await runtimes.start(AGENT);
  engine.endProcess("a_1", "ceiling");
  await memory.checkRunning();
  await runtimes.stopAllOutdated();
  assert.equal(engine.containers.length, 1);
});

test("a look waits for nothing the instance's container is locked by", async () => {
  const engine = new SandboxEngine();
  const { generations, sandboxes, runtimes, memory, shown } = await pressureOn(engine);
  generations.claim([CLAIM], "r_1");
  await runtimes.start(AGENT);
  await memory.followTurn(INSTANCE, TURN);
  engine.endProcess("a_1", "ceiling");
  const [entered, gate] = [deferred<void>(), deferred<void>()];
  sandboxes.fits = async () => {
    entered.resolve();
    await gate.promise;
    return true;
  };
  const starting = runtimes.start(AGENT);
  await entered.promise;
  assert.equal(await within(memory.check(INSTANCE), 5_000, "the look"), null);
  assert.equal(shown.length, 1);
  gate.resolve();
  await starting;
});

test("a restarted orchestrator shows no process again, misses none, and counts a new container from none", async () => {
  const engine = new SandboxEngine();
  const before = await pressureOn(engine);
  before.generations.claim([CLAIM], "r_1");
  await before.runtimes.start(AGENT);
  engine.endProcess("a_1", "ceiling");
  await before.memory.check(INSTANCE);

  const { db, generations, runtimes, memory, shown } = await pressureOn(engine, before.db);
  generations.claim([CLAIM], "r_2");
  await memory.followTurn(INSTANCE, TURN);
  await memory.check(INSTANCE);
  assert.deepEqual(shown, []);
  engine.endProcess("a_1", "ceiling");
  await memory.check(INSTANCE);
  assert.equal(shown.length, 1);

  const { creation } = db.runtimes.get("a_1") ?? {};
  await runtimes.start(AGENT);
  assert.equal(engine.created.length, 2);
  assert.notEqual(db.runtimes.get("a_1")?.creation, creation);
  engine.endProcess("a_1", "ceiling");
  await memory.followTurn(INSTANCE, TURN);
  await memory.check(INSTANCE);
  assert.equal(shown.length, 2, "the new container counts from none");
});

test("a container that had a process ended is not used by a start after the orchestrator restarts", async () => {
  const engine = new SandboxEngine();
  const before = await pressureOn(engine);
  before.generations.claim([CLAIM], "r_1");
  await before.runtimes.start(AGENT);
  engine.endProcess("a_1", "ceiling");
  await before.memory.check(INSTANCE);
  assert.equal(engine.created.length, 1);

  const { runtimes } = await pressureOn(engine, before.db);
  await runtimes.start(AGENT);
  assert.deepEqual([engine.created.length, engine.containers.length], [2, 1]);
  await runtimes.start(AGENT);
  assert.equal(engine.created.length, 2, "the new container is kept");
});

test("a process ended in a container no known turn ran in is on no run", async () => {
  const engine = new SandboxEngine();
  const { runtimes, memory, shown } = await pressureOn(engine);
  await memory.followTurn(INSTANCE, TURN);
  await runtimes.start(AGENT);
  await memory.followTurn(INSTANCE, TURN);
  await runtimes.stop({ agentId: "a_1", instanceId: INSTANCE, machineId: "mach_1" });
  await runtimes.start(AGENT);
  engine.endProcess("a_1", "ceiling");
  await memory.checkRunning();
  await runtimes.stopAllOutdated();
  assert.deepEqual([shown, engine.containers.length], [[], 0]);
});

test("a stopped instance has nothing to check, and one that does not answer fails its own check alone", async () => {
  const engine = new SandboxEngine();
  const { db, sandboxes, runtimes, memory, shown } = await pressureOn(engine);
  assert.deepEqual([await memory.check(INSTANCE), await memory.claimKill(INSTANCE)], [null, null]);
  await runtimes.start(AGENT);
  const other = agentRow({ id: "a_2", instance_id: asInstanceId("a_2") });
  await runtimes.start(other);
  await memory.followTurn(other.instance_id, TURN);
  engine.endProcess("a_2", "pool");
  const connect = sandboxes.connectRunning.bind(sandboxes);
  sandboxes.connectRunning = async (key) => {
    if (key.instanceId === INSTANCE) throw new SandboxError("gone");
    return connect(key);
  };
  assert.equal((await memory.check(INSTANCE))?.fields.operation, "memory.check");
  await memory.checkRunning();
  assert.equal(shown.length, 1);

  sandboxes.connectRunning = async () => null;
  assert.equal(await memory.claimKill(INSTANCE), null, "its container is not running");
  assert.equal(db.runtimes.get("a_1")?.memory_kills, 0);
});

test("a container that does not answer holds its check up for the time a look has, and no longer", async () => {
  const engine = new SandboxEngine();
  const { db, sandboxes, runtimes } = await pressureOn(engine);
  await runtimes.start(AGENT);
  sandboxes.connectRunning = () => new Promise(() => undefined);
  const events = { recordError: async () => undefined };
  const failure = await new MemoryPressure({ db, sandboxes, runtimes, events }, 20).check(INSTANCE);
  assert.equal(failure?.fields.operation, "memory.check");
  assert.match(String(failure?.error), /took more than 0.02 seconds/);
});
