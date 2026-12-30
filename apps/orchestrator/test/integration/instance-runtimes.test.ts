import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import type { Database } from "../../src/db/client.js";
import { installId } from "../../src/db/install.js";
import { insertInstance, newInstanceId } from "../../src/db/instances.js";
import { listActiveRuns } from "../../src/db/runs.js";
import { getRuntime, recordMemoryKills, retireRuntime, saveRuntime } from "../../src/db/runtimes.js";
import { generationLive } from "../../src/generation/completion.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { sleep } from "../../src/lib/event.js";
import type { InstanceId } from "../../src/lib/instance-ids.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { completionReply, deferred } from "../helpers/generation.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { runtimeOf, SandboxEngine, STANDARD } from "../helpers/sandbox-engine.js";

// Instances run through the API on a sandbox server that holds one container per identity: each
// has a container of its own, and its home outlives it.

const OWNER = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const JSON_OWNER = { ...OWNER, "content-type": "application/json" };
const dbName = uniqueDbName("agent_platform_instance_containers");
const previousStream = generationLive.streamCompletion;
const engine = new SandboxEngine();
const root = tempDir("guilds-containers-ws-");
/** While set, every model call waits for it. */
let hold: ReturnType<typeof deferred<void>> | null = null;
/** Called as each model call begins. */
let modelCalled: () => void = () => undefined;

let database: Database;
let app: FastifyInstance;
let loop: GenerationLoop;
let agentId: string;
let machineId: string;
let second: InstanceId;

before(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  generationLive.streamCompletion = async function* stream() {
    modelCalled();
    await hold?.promise;
    yield ["done", completionReply("done")];
  };
  database = await connect(await createIsolatedDatabase(dbName));
  const db = database.pool;
  await connectModelProvider(db, "org_home", "deepinfra");
  const notes = new NotesStore(tempDir("guilds-containers-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  loop = generationLoop(db, {
    mcp: mcpPool(db),
    notes,
    workspaceRoot: root,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: await engine.provider({ workspaceRoot: root, installId: await installId(db) }),
    artifacts: artifactStore(db, notes.templates),
  });
  app = await buildApp(database, { db, notes, scripts: agentScripts(db), schedules: agentSchedules(db), generation: loop });
  const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: JSON_OWNER, payload: { name: "containers" } });
  const agent = await app.inject({
    method: "POST", url: `/api/guilds/${guild.json().id}/agents`, headers: JSON_OWNER,
    payload: { name: "worker", config: { model: TEST_MODEL, browser: false } },
  });
  assert.equal(agent.statusCode, 201, agent.body);
  agentId = String(agent.json().id);
  machineId = String(agent.json().machine_id);
  second = newInstanceId();
  await insertInstance(db, { id: second, agentId, ordinal: 2, machineId, state: "ready" }, new Date());
});

afterEach(async () => {
  hold?.resolve();
  hold = null;
  modelCalled = () => undefined;
  engine.createRefusal = null;
  engine.paged = () => undefined;
  await idle();
});

after(async () => {
  generationLive.streamCompletion = previousStream;
  await loop.close();
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

async function idle(): Promise<void> {
  for (let attempt = 0; attempt < 400 && loop.isAgentBusy(agentId); attempt += 1) await sleep(25);
  assert.equal(loop.isAgentBusy(agentId), false);
}

async function startRun(instanceId: string): Promise<string> {
  const started = await app.inject({
    method: "POST", url: `/api/agents/${agentId}/runs`, headers: JSON_OWNER, payload: { message: "go", instance_id: instanceId },
  });
  assert.equal(started.statusCode, 202, started.body);
  return String(started.json().id);
}

/** Starts a run whose generation has its container and is at its model call, which waits for `hold`. */
async function generatingRun(instanceId: string): Promise<string> {
  const waiting = deferred<void>();
  modelCalled = waiting.resolve;
  const runId = await startRun(instanceId);
  await waiting.promise;
  return runId;
}

/** Runs one turn on the instance to its end; the run's errors. */
async function turn(instanceId: string): Promise<Array<{ operation: string; message: string }>> {
  const runId = await startRun(instanceId);
  await idle();
  return (await app.inject({ method: "GET", url: `/api/runs/${runId}`, headers: OWNER })).json().errors;
}

function stop(instanceId: string) {
  return app.inject({ method: "POST", url: `/api/agents/${agentId}/instances/${instanceId}/stop`, headers: OWNER });
}

/** Leaves the instance stopped before a test, past the limit on how often the route may be asked. */
async function startStopped(instanceId: InstanceId): Promise<void> {
  await loop.instances.stop(agentId, instanceId);
  assert.equal(await getRuntime(database.pool, instanceId), null);
}

/** Each of the agent's instances the API lists, with what it says of its container. */
async function listedRuntimes(): Promise<Array<[string, string]>> {
  const listed = await app.inject({ method: "GET", url: `/api/agents/${agentId}/instances`, headers: OWNER });
  assert.equal(listed.statusCode, 200, listed.body);
  const { instances } = listed.json() as { instances: Array<{ id: string; runtime: string }> };
  return instances.map((instance) => [instance.id, instance.runtime]);
}

/** The ids of the agent's instances the API lists as running. */
async function running(): Promise<string[]> {
  return (await listedRuntimes()).filter(([, runtime]) => runtime === "running").map(([id]) => id);
}

test("two instances on one machine run in a container each, with their own home mounted alone", async () => {
  assert.deepEqual(await running(), []);
  assert.deepEqual([await turn(agentId), await turn(second)], [[], []]);
  assert.deepEqual(engine.containers.map((container) => container.id).sort(), [agentId, second].sort());
  assert.deepEqual(
    engine.created.map((created) => created.volumes.map((volume) => volume.host.path)),
    [[path.join(root, machineId, agentId)], [path.join(root, machineId, second)]],
  );
  assert.deepEqual(await running(), [agentId, second]);
});

test("a stop removes the instance's container alone and keeps its home, which its next turn has", async () => {
  const note = path.join(root, machineId, second, "note.txt");
  writeFileSync(note, "kept");
  const stopped = await stop(second);
  assert.equal(stopped.statusCode, 204, stopped.body);
  assert.deepEqual(engine.containers.map((container) => container.id), [agentId]);
  assert.deepEqual(await running(), [agentId]);
  assert.equal((await stop(second)).statusCode, 204, "stopping a stopped instance changes nothing");

  assert.deepEqual(await turn(second), []);
  assert.equal(readFileSync(note, "utf8"), "kept");
  assert.equal(engine.created.at(-1)?.volumes[0]?.host.path, path.dirname(note), "the new container mounts the same home");
  assert.deepEqual(await running(), [agentId, second]);
});

test("a stop is refused while the instance generates, for another agent's instance, and when its container stays", async () => {
  hold = deferred<void>();
  await generatingRun(second);
  assert.equal((await stop(second)).statusCode, 409);
  hold.resolve();
  await idle();
  assert.equal((await stop(newInstanceId())).statusCode, 404);

  engine.stuck.add(second);
  assert.equal((await stop(second)).statusCode, 503);
  assert.equal((await getRuntime(database.pool, second))?.state, "unknown");
  engine.stuck.clear();
  await loop.runtimes.reconcile();
  assert.equal((await getRuntime(database.pool, second))?.state, "running", "its container still runs");
  assert.equal((await stop(second)).statusCode, 204, "a repeat stops it");
  assert.deepEqual(await running(), [agentId]);
});

test("an instance is listed as its container is known: running only once confirmed, and stopped from any state", async () => {
  engine.createRefusal = new Error("no space left on the host");
  assert.equal((await turn(second)).length, 1);
  assert.deepEqual(await listedRuntimes(), [[agentId, "running"], [second, "unknown"]]);
  engine.createRefusal = null;
  assert.equal((await stop(second)).statusCode, 204, "the failed start is cleared");
  assert.deepEqual(await listedRuntimes(), [[agentId, "running"], [second, "stopped"]]);

  for (const state of ["starting", "stopping"] as const) {
    await saveRuntime(database.pool, { instance_id: second, machine_id: machineId, state, creation: "rt_cut_off" });
    assert.deepEqual(await listedRuntimes(), [[agentId, "running"], [second, state]]);
    assert.equal((await stop(second)).statusCode, 204);
    assert.deepEqual(await listedRuntimes(), [[agentId, "running"], [second, "stopped"]]);
  }
});

test("a generating instance outlives a pass whose listing its container is missing from", async () => {
  hold = deferred<void>();
  await generatingRun(second);
  const row = await getRuntime(database.pool, second);
  // The container is the first of the second page until one of the first page goes, which moves it there.
  const newer = Array.from({ length: 100 }, (_, index) => ({ id: `sbx_newer_${index}`, state: "Running", metadata: { machine_id: "mach_other" } }));
  engine.containers.push(...newer);
  engine.killed = [];
  engine.paged = () => {
    engine.containers = engine.containers.filter((container) => container.id !== "sbx_newer_50");
  };
  await loop.runtimes.reconcile();
  assert.equal(engine.containers.some((container) => container.id === "sbx_newer_50"), false);
  engine.unlisted.add(second);
  await loop.runtimes.reconcile();
  assert.deepEqual([engine.unlisted.size, engine.killed], [0, []]);
  assert.deepEqual(await getRuntime(database.pool, second), row);
  hold.resolve();
  await idle();
  engine.containers = engine.containers.filter((container) => !container.id.startsWith("sbx_newer_"));
});

test("a run cut off on a second instance is read back as that instance's", async () => {
  const runId = await startRun(second);
  await idle();
  const cutOff = (await listActiveRuns(database.pool)).find((run) => run.id === runId);
  assert.deepEqual([cutOff?.instance_id, cutOff?.instance_ordinal], [second, 2]);
});

test("a start cut off between the create and its answer is reconciled to the one container it made", async () => {
  assert.deepEqual(await turn(second), []);
  const row = await getRuntime(database.pool, second);
  assert.ok(row);
  await saveRuntime(database.pool, { ...row, state: "starting" });
  await loop.runtimes.reconcile();
  assert.equal((await getRuntime(database.pool, second))?.state, "running");
  assert.equal(engine.containers.filter((container) => container.id === second).length, 1);
});

test("an exited container does not block its instance", async () => {
  for (const container of engine.containers) container.state = "Terminated";
  assert.deepEqual(await turn(second), []);
  assert.deepEqual(engine.containers.filter((container) => container.id === second).map((container) => container.state), ["Running"]);
});

test("a container that exits as its instance's next turn starts leaves a replacement that no removal of it reaches", async () => {
  assert.deepEqual(await turn(second), []);
  const listed = (await loop.machines.sandboxes.listContainers()).containers.find((container) => container.instanceId === second);
  assert.ok(listed);
  // It goes once the start has seen that it fits.
  engine.paged = (filter) => {
    if (filter.metadata?.instance_id === second) {
      engine.paged = () => undefined;
      engine.containers = engine.containers.filter((container) => container.id !== second);
    }
  };
  assert.deepEqual(await turn(second), []);
  const row = await getRuntime(database.pool, second);
  assert.notEqual(row?.creation, listed.creation);
  assert.equal(await loop.machines.sandboxes.removeContainer(listed), "replaced");
  assert.deepEqual(
    engine.containers.filter((container) => container.id === second).map((container) => container.metadata.creation),
    [row?.creation],
  );
});

test("another install's containers on the engine outlive a reconciliation here", async () => {
  const machine = { ...STANDARD, id: "mach_other" };
  const other = await engine.provider({ installId: "install_other", workspaceRoot: root });
  await other.ensure(runtimeOf("a_other", machine), "rt_other");
  engine.containers.push({ id: "sbx_other", state: "Running", metadata: { machine_id: "mach_other" } });
  engine.killed = [];
  await loop.runtimes.reconcile();
  const theirs = engine.containers.filter((container) => container.metadata.machine_id === "mach_other");
  assert.deepEqual(theirs.map((container) => container.id), ["a_other", "sbx_other"]);
  assert.deepEqual(engine.killed.filter((id) => theirs.some((container) => container.id === id)), []);
  engine.containers = engine.containers.filter((container) => container.metadata.machine_id !== "mach_other");
});

test("a container left from when machines had one each is removed, and only this install's", async () => {
  engine.containers.push({ id: "sbx_shared", state: "Running", metadata: { machine_id: machineId } });
  await loop.runtimes.reconcile();
  assert.equal(engine.containers.some((container) => container.id === "sbx_shared"), false);
});

test("a machine's new size stops an idle instance at once and a generating one when it ends", async () => {
  assert.deepEqual([await turn(agentId), await turn(second)], [[], []]);
  hold = deferred<void>();
  await generatingRun(second);
  const resized = await app.inject({
    method: "PATCH", url: `/api/orgs/org_home/machines/${machineId}`, headers: JSON_OWNER, payload: { box: "code" },
  });
  assert.equal(resized.statusCode, 200, resized.body);
  assert.deepEqual(await running(), [second]);
  hold.resolve();
  await idle();
  for (let attempt = 0; attempt < 200 && (await running()).length > 0; attempt += 1) await sleep(10);
  assert.deepEqual(await running(), []);
  assert.deepEqual(await turn(second), []);
  assert.equal(engine.created.at(-1)?.extensions["opensandbox.extensions.resource-pool-memory-mib"], "4096");
});

test("a machine whose pool cannot be put in place leaves the instance unavailable, its run saying why", async () => {
  await startStopped(second);
  engine.refusePools("the cgroup filesystem is read-only");
  const errors = await turn(second);
  assert.match(errors.map((error) => error.message).join("\n"), new RegExp(`resource pool of machine ${machineId} is not in place: .*read-only`));
  assert.equal(engine.containers.some((container) => container.id === second), false);
  assert.ok(existsSync(path.join(root, machineId, second)));
});

test("a turn in which a process was ended for memory says so though it succeeded, and the next one has a new container", async () => {
  await startStopped(second);
  modelCalled = () => engine.endProcess(second, "ceiling");
  assert.deepEqual((await turn(second)).map(({ operation, message }) => [operation, message]), [
    ["memory.full", "a process of this agent was stopped for memory: the instance reached its 2 GiB ceiling"],
  ]);
  modelCalled = () => undefined;
  const created = engine.created.length;
  assert.deepEqual(await turn(second), [], "the process is not shown again");
  assert.equal(engine.created.length, created + 1);
});

test("one look finds a process ended in an idle instance and stops its container", async () => {
  assert.deepEqual(await turn(second), []);
  engine.endProcess(second, "ceiling");
  await loop.inspectInstances();
  assert.equal(engine.containers.some((container) => container.id === second), false);
  assert.equal(await getRuntime(database.pool, second), null);
});

test("a process ended while a turn waits shows on its run at the next look, naming the machine, and a restart does not forget it", async () => {
  await startStopped(second);
  hold = deferred<void>();
  const runId = await generatingRun(second);
  engine.endProcess(second, "pool");
  await loop.inspectInstances();
  const errors = (await app.inject({ method: "GET", url: `/api/runs/${runId}`, headers: OWNER })).json().errors;
  assert.deepEqual(errors.map((error: { message: string }) => error.message), [
    "a process of this agent was stopped for memory: its machine default reached its limit (the instance held at most 1 GiB of its 2 GiB)",
  ]);
  const row = await getRuntime(database.pool, second);
  assert.ok(row);
  assert.equal(row.memory_kills, 1);
  await saveRuntime(database.pool, { ...row, state: "unknown" });
  const known = await getRuntime(database.pool, second);
  assert.deepEqual([known?.memory_kills, known?.retired], [1, true], "the same container keeps its count, and stays retired");
  assert.equal(await recordMemoryKills(database.pool, row, 2), null, "a container not known to run counts none");
  await saveRuntime(database.pool, { ...row, creation: "rt_next" });
  const next = await getRuntime(database.pool, second);
  assert.deepEqual([next?.memory_kills, next?.retired], [0, false], "another starts from none");
  await saveRuntime(database.pool, row);
});

test("a container a lost turn's harness may still run in is not used by the instance's next turn, nor after a restart", async () => {
  await startStopped(second);
  await retireRuntime(database.pool, second);
  assert.equal(await getRuntime(database.pool, second), null, "a stopped instance has none to retire");
  const runId = await startRun(second);
  await idle();
  const before = await getRuntime(database.pool, second);
  assert.ok(before);
  // What a process that died mid-turn leaves, on a host its successor cannot read.
  const turnLost = { call_id: "turn_1", generation: 1, harness: "claude-code", session_id: null, log_path: "turn_1.jsonl" };
  await database.pool.query(
    `UPDATE runs SET metadata = metadata || jsonb_build_object('harness_turn', $2::jsonb),
       config_snapshot = config_snapshot || '{"model": null, "harness": "claude-code"}'::jsonb WHERE id = $1`,
    [runId, JSON.stringify(turnLost)],
  );
  const { sandboxes } = loop.machines;
  const list = sandboxes.listContainers.bind(sandboxes);
  sandboxes.listContainers = async () => ({ containers: [], unreadMachines: [machineId] });
  try {
    await loop.reconcile();
  } finally {
    sandboxes.listContainers = list;
  }
  await database.pool.query("UPDATE runs SET status = 'completed' WHERE id = $1", [runId]);
  await loop.reconcile();
  const marked = await getRuntime(database.pool, second);
  assert.deepEqual([marked?.creation, marked?.retired], [before.creation, true]);
  assert.deepEqual(await turn(second), []);
  const after = await getRuntime(database.pool, second);
  assert.equal(after?.retired, false);
  assert.notEqual(after?.creation, before.creation);
  assert.deepEqual(
    engine.containers.filter((container) => container.id === second).map((container) => container.metadata.creation),
    [after?.creation],
  );
});
