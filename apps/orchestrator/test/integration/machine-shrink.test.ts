import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import type { Database } from "../../src/db/client.js";
import { installId } from "../../src/db/install.js";
import { getRuntime } from "../../src/db/runtimes.js";
import { generationLive } from "../../src/generation/completion.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { asInstanceId } from "../../src/lib/instance-ids.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { OPEN_POLICY, type OrgPolicy } from "../../src/policy/index.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { completionReply, deferred } from "../helpers/generation.js";
import { blockedOnLifecycle } from "../helpers/lifecycle.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { SandboxEngine } from "../helpers/sandbox-engine.js";
import { until } from "../helpers/until.js";

// A machine resized through the API: a smaller size is written only once nothing runs in its pool,
// and a larger one is not taken from the pool by a start that read the size before.

const OWNER = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const JSON_OWNER = { ...OWNER, "content-type": "application/json" };
const LARGE = { box: "custom", cpu: 4, memory_mib: 8192 };
const SMALL = { box: "custom", cpu: 1.5, memory_mib: 3072 };
const dbName = uniqueDbName("agent_platform_machine_shrink");
const previousStream = generationLive.streamCompletion;
const engine = new SandboxEngine();
/** While set, every model call waits for it. */
let hold: ReturnType<typeof deferred<void>> | null = null;
/** Called as each model call begins. */
let modelCalled: () => void = () => undefined;
/** The machine no execution target takes, when a test names one. */
let unplaceable = "";
/** Core's policy with one execution target, which every machine but `unplaceable` is on. */
const policy: OrgPolicy = {
  ...OPEN_POLICY,
  targets: {
    resolve: async (db, { orgId }) => {
      const { rows } = await db.query<{ id: string }>("SELECT id FROM machines WHERE org_id = $1 AND id <> $2", [orgId, unplaceable]);
      return { id: "host", orgId, machineIds: rows.map((row) => row.id) };
    },
    bind: async () => undefined,
  },
};
let machines = 0;
let agents = 0;

let database: Database;
let app: FastifyInstance;
let loop: GenerationLoop;
let guildId: string;
/** A large machine of the test's own, with one idle agent whose container runs. */
let machineId: string;
let agentId: string;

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
  const root = tempDir("guilds-shrink-ws-");
  const notes = new NotesStore(tempDir("guilds-shrink-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  loop = generationLoop(db, {
    mcp: mcpPool(db),
    notes,
    workspaceRoot: root,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: await engine.provider({ workspaceRoot: root, installId: await installId(db) }),
    artifacts: artifactStore(db, notes.templates),
  });
  app = await buildApp(database, { db, notes, scripts: agentScripts(db), schedules: agentSchedules(db), generation: loop, policy });
});

beforeEach(async () => {
  machineId = await addMachine();
  const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: JSON_OWNER, payload: { name: `guild-${machines}` } });
  assert.equal(guild.statusCode, 201, guild.body);
  guildId = String(guild.json().id);
  agentId = await addAgent(machineId);
  await wake(agentId);
  engine.killed = [];
  engine.killing = [];
});

afterEach(async () => {
  hold?.resolve();
  hold = null;
  modelCalled = () => undefined;
  unplaceable = "";
  engine.killGate = null;
  engine.creating = async () => undefined;
  engine.paged = () => undefined;
  engine.stuck.clear();
  await until("every generation ends", () => loop.generations.runIds().length === 0);
});

after(async () => {
  generationLive.streamCompletion = previousStream;
  await loop.close();
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

async function addMachine(): Promise<string> {
  machines += 1;
  const added = await app.inject({
    method: "POST", url: "/api/orgs/org_home/machines", headers: JSON_OWNER, payload: { name: `machine-${machines}`, ...LARGE },
  });
  assert.equal(added.statusCode, 201, added.body);
  return String(added.json().id);
}

async function addAgent(onMachine: string): Promise<string> {
  agents += 1;
  const created = await app.inject({
    method: "POST", url: `/api/guilds/${guildId}/agents`, headers: JSON_OWNER,
    payload: { name: `agent-${agents}`, config: { model: TEST_MODEL, browser: false }, machine_id: onMachine },
  });
  assert.equal(created.statusCode, 201, created.body);
  return String(created.json().id);
}

/** Wakes the agent's primary as an operator's tab does, and leaves it idle. */
async function wake(id: string): Promise<void> {
  await loop.machines.withInstance(id, undefined, async () => undefined);
}

/** Starts a run on the agent, which waits at its model call for `hold`. */
async function work(id: string): Promise<void> {
  hold = deferred<void>();
  const waiting = deferred<void>();
  modelCalled = waiting.resolve;
  const started = await app.inject({ method: "POST", url: `/api/agents/${id}/runs`, headers: JSON_OWNER, payload: { message: "go" } });
  assert.equal(started.statusCode, 202, started.body);
  await waiting.promise;
}

async function resize(change: Record<string, string | number>) {
  return app.inject({ method: "PATCH", url: `/api/orgs/org_home/machines/${machineId}`, headers: JSON_OWNER, payload: change });
}

async function sizeOf(id: string): Promise<{ cpu: number; memory_mib: number }> {
  const listed = await app.inject({ method: "GET", url: "/api/orgs/org_home/machines", headers: OWNER });
  const machine = (listed.json() as Array<{ id: string; cpu: number; memory_mib: number }>).find((item) => item.id === id);
  assert.ok(machine);
  return { cpu: machine.cpu, memory_mib: machine.memory_mib };
}

const isRunning = (id: string): boolean => engine.containers.some((container) => container.id === id);

/** The limits the last container asked of its machine's pool: CPU, memory, and processes. */
function lastPool(): Array<string | undefined> {
  const extensions = engine.created.at(-1)?.extensions ?? {};
  return ["cpu-millis", "memory-mib", "pids"].map((limit) => extensions[`opensandbox.extensions.resource-pool-${limit}`]);
}

test("a machine with an instance at work is not made smaller, and nothing on it stops", async () => {
  const busy = await addAgent(machineId);
  await work(busy);
  for (const change of [SMALL, { box: "custom", cpu: 1, memory_mib: 8192 }, { box: "custom", cpu: 8, memory_mib: 4096 }]) {
    const refused = await resize(change);
    assert.equal(refused.statusCode, 409, refused.body);
    assert.match(refused.json().detail, /^machine-\d+ cannot be made smaller while 1 instance is working on it; try again once it ends, or cancel the work first$/);
  }
  assert.deepEqual(await sizeOf(machineId), { cpu: 4, memory_mib: 8192 });
  assert.deepEqual([isRunning(agentId), isRunning(busy), engine.killing], [true, true, []]);
});

test("a machine made smaller stops its idle instances, and the next start gives its pool the new size", async () => {
  assert.deepEqual(lastPool(), ["4000", "8192", "16384"]);
  const other = await addAgent(machineId);
  await wake(other);
  const resized = await resize(SMALL);
  assert.equal(resized.statusCode, 200, resized.body);
  assert.deepEqual([isRunning(agentId), isRunning(other)], [false, false]);
  assert.deepEqual(await sizeOf(machineId), { cpu: 1.5, memory_mib: 3072 });
  await wake(agentId);
  assert.deepEqual(lastPool(), ["1500", "3072", "6144"]);
});

test("a start during the change waits for it and runs under the new size", async (t) => {
  const gate = deferred<void>();
  engine.killGate = gate.promise;
  const resizing = resize(SMALL);
  await until("a kill of the idle instance", () => engine.killing.includes(agentId));
  assert.deepEqual(await sizeOf(machineId), { cpu: 4, memory_mib: 8192 }, "the size is written once nothing runs");
  const created = engine.created.length;
  const start = await blockedOnLifecycle(t, { generations: loop.generations, agentId }, () => wake(agentId));
  assert.equal(engine.created.length, created);
  gate.resolve();
  assert.equal((await resizing).statusCode, 200);
  await start.result;
  assert.equal(engine.created.length, created + 1);
  assert.deepEqual(lastPool(), ["1500", "3072", "6144"]);
});

test("a machine keeps its size when a container on it does not stop, and is made smaller by a repeat", async () => {
  engine.stuck.add(agentId);
  const refused = await resize(SMALL);
  assert.equal(refused.statusCode, 503, refused.body);
  assert.match(refused.json().detail, /could not confirm that the containers of machine-\d+ stopped; it keeps its size: try again/);
  assert.deepEqual(await sizeOf(machineId), { cpu: 4, memory_mib: 8192 });
  engine.stuck.clear();
  assert.equal((await resize(SMALL)).statusCode, 200);
  assert.equal(await getRuntime(database.pool, asInstanceId(agentId)), null);
});

test("a machine whose host cannot be read is not made smaller", async () => {
  const { sandboxes } = loop.machines;
  const list = sandboxes.listContainers.bind(sandboxes);
  sandboxes.listContainers = async () => ({ containers: [], unreadMachines: [machineId] });
  try {
    const refused = await resize(SMALL);
    assert.equal(refused.statusCode, 503, refused.body);
    assert.match(refused.json().detail, /the host of machine-\d+ cannot be read now/);
  } finally {
    sandboxes.listContainers = list;
  }
  assert.deepEqual([await sizeOf(machineId), isRunning(agentId)], [{ cpu: 4, memory_mib: 8192 }, true]);
});

test("a larger size, a disk cap and a name are saved while instances work, and stop none that does", async () => {
  await work(agentId);
  for (const change of [{ max_workspace_mib: 20480 }, { name: `renamed-${machines}` }, { box: "custom", cpu: 5, memory_mib: 8192 }]) {
    const saved = await resize(change);
    assert.equal(saved.statusCode, 200, saved.body);
  }
  assert.deepEqual([await sizeOf(machineId), isRunning(agentId), engine.killing], [{ cpu: 5, memory_mib: 8192 }, true, []]);
});

test("a start under way as its machine is made larger does not take the larger size from the pool", async () => {
  assert.equal((await resize(SMALL)).statusCode, 200);
  const other = await addAgent(machineId);
  const [asked, gate, looked] = [deferred<void>(), deferred<void>(), deferred<void>()];
  engine.creating = async (id) => {
    if (id === agentId) {
      asked.resolve();
      await gate.promise;
    }
  };
  const early = wake(agentId);
  await asked.promise;
  const resizing = resize(LARGE);
  await until("the larger size is written", async () => (await sizeOf(machineId)).cpu === LARGE.cpu);
  // A start's last look before its create is for a container that serves its whole machine.
  engine.paged = ({ metadata }) => {
    if (metadata?.machine_id === machineId) looked.resolve();
  };
  const late = wake(other);
  await looked.promise;
  // The engine answers from memory: a create that waits for nothing is done by then.
  await setImmediate();
  gate.resolve();
  await Promise.all([early, late]);
  const resized = await resizing;
  assert.equal(resized.statusCode, 200, resized.body);
  assert.deepEqual([engine.created.at(-1)?.metadata.instance_id, lastPool()], [other, ["4000", "8192", "16384"]]);
});

test("a disk cap and a name stop no idle instance", async () => {
  assert.equal((await resize({ name: `kept-${machines}`, max_workspace_mib: 4096 })).statusCode, 200);
  assert.deepEqual([isRunning(agentId), engine.killing], [true, []]);
});

test("a container of an agent that changed machine counts while it is in the pool", async () => {
  const target = await addMachine();
  await work(agentId);
  const moved = await app.inject({ method: "PUT", url: `/api/agents/${agentId}/machine`, headers: JSON_OWNER, payload: { machine_id: target } });
  assert.equal(moved.statusCode, 200, moved.body);
  const refused = await resize(SMALL);
  assert.equal(refused.statusCode, 409, refused.body);
  assert.match(refused.json().detail, /1 instance is working/);
  assert.equal(isRunning(agentId), true);
  hold?.resolve();
  await until("the generation ends", () => !loop.isAgentBusy(agentId));
  assert.equal(isRunning(agentId), true, "it fits its instance still, in the pool it was left in");
  const resized = await resize(SMALL);
  assert.equal(resized.statusCode, 200, resized.body);
  assert.equal(isRunning(agentId), false);
});

test("a container that serves the whole machine goes before the machine is made smaller", async () => {
  engine.containers.push({ id: `sbx_${machineId}`, state: "Running", metadata: { machine_id: machineId } });
  assert.equal((await resize(SMALL)).statusCode, 200);
  assert.equal(isRunning(`sbx_${machineId}`), false);
});

test("an agent placed on the machine while its instances stop leaves it at its size", async () => {
  const gate = deferred<void>();
  engine.killGate = gate.promise;
  const resizing = resize(SMALL);
  await until("a kill of the idle instance", () => engine.killing.includes(agentId));
  await addAgent(machineId);
  gate.resolve();
  const refused = await resizing;
  assert.equal(refused.statusCode, 409, refused.body);
  assert.match(refused.json().detail, /^machine-\d+ changed while this change was being saved, and the change was not written; try again$/);
  assert.deepEqual(await sizeOf(machineId), { cpu: 4, memory_mib: 8192 });
});

test("a change saved while the instances stop is kept, and the smaller size is refused", async () => {
  const gate = deferred<void>();
  engine.killGate = gate.promise;
  const resizing = resize(SMALL);
  await until("a kill of the idle instance", () => engine.killing.includes(agentId));
  const saved = await resize({ name: `renamed-${machines}`, max_workspace_mib: 20480 });
  assert.equal(saved.statusCode, 200, saved.body);
  gate.resolve();
  const refused = await resizing;
  assert.equal(refused.statusCode, 409, refused.body);
  assert.match(refused.json().detail, /^machine-\d+ changed while this change was being saved, and the change was not written; try again$/);
  const { rows } = await database.pool.query("SELECT name, max_workspace_mib::int AS disk FROM machines WHERE id = $1", [machineId]);
  assert.deepEqual(rows, [{ name: `renamed-${machines}`, disk: 20480 }]);
  assert.deepEqual(await sizeOf(machineId), { cpu: 4, memory_mib: 8192 });
  assert.equal((await resize(SMALL)).statusCode, 200);
});

test("a size that is smaller only than the one another resize has just written is refused", async () => {
  assert.equal((await resize({ box: "custom", cpu: 1, memory_mib: 2048 })).statusCode, 200);
  const other = await database.pool.connect();
  try {
    await other.query("BEGIN");
    await other.query("UPDATE machines SET cpu = 6, memory_mib = 8192 WHERE id = $1", [machineId]);
    const { rows } = await other.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    const resizing = resize({ box: "custom", cpu: 2, memory_mib: 4096 });
    await until("the resize waits for the one before it", async () => {
      const waiting = await database.pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))",
        [rows[0]?.pid],
      );
      return waiting.rows.length > 0;
    });
    await other.query("COMMIT");
    const refused = await resizing;
    assert.equal(refused.statusCode, 409, refused.body);
    assert.match(refused.json().detail, /changed while this change was being saved/);
  } finally {
    other.release();
  }
  assert.deepEqual(await sizeOf(machineId), { cpu: 6, memory_mib: 8192 });
});

test("a smaller size refused for its name, its placement or by an extension's own check stops nothing", async () => {
  const [named] = (await database.pool.query<{ name: string }>("SELECT name FROM machines WHERE id = $1", [await addMachine()])).rows;
  assert.ok(named);
  const taken = await resize({ ...SMALL, name: named.name });
  assert.equal(taken.statusCode, 409, taken.body);
  assert.match(taken.json().detail, /^machine-\d+ is already a machine of this organisation$/);
  unplaceable = machineId;
  const unplaced = await resize(SMALL);
  assert.equal(unplaced.statusCode, 409, unplaced.body);
  assert.match(unplaced.json().detail, /no matching execution target/);
  unplaceable = "";
  await database.pool.query(`
    CREATE FUNCTION refuse_resize() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'host capacity exceeded'; END $$;
    CREATE TRIGGER refuse_resize AFTER UPDATE ON machines FOR EACH ROW EXECUTE FUNCTION refuse_resize()`);
  try {
    const vetoed = await resize(SMALL);
    assert.equal(vetoed.statusCode, 500, vetoed.body);
  } finally {
    await database.pool.query("DROP TRIGGER refuse_resize ON machines; DROP FUNCTION refuse_resize()");
  }
  assert.deepEqual([await sizeOf(machineId), isRunning(agentId), engine.killing], [{ cpu: 4, memory_mib: 8192 }, true, []]);
  assert.equal((await resize(SMALL)).statusCode, 200);
});

test("a name another machine is given while the instances stop leaves the machine at its size", async () => {
  const other = await addMachine();
  const gate = deferred<void>();
  engine.killGate = gate.promise;
  const resizing = resize({ ...SMALL, name: `taken-${machines}` });
  await until("a kill of the idle instance", () => engine.killing.includes(agentId));
  await database.pool.query("UPDATE machines SET name = $2 WHERE id = $1", [other, `taken-${machines}`]);
  gate.resolve();
  const refused = await resizing;
  assert.equal(refused.statusCode, 409, refused.body);
  assert.match(refused.json().detail, /is already a machine of this organisation/);
  assert.deepEqual(await sizeOf(machineId), { cpu: 4, memory_mib: 8192 });
});

test("a size below the minimum of an agent on the machine is refused before anything stops", async () => {
  const browser = await app.inject({
    method: "POST", url: `/api/guilds/${guildId}/agents`, headers: JSON_OWNER,
    payload: { name: "browser", config: { model: TEST_MODEL, browser: true }, machine_id: machineId },
  });
  assert.equal(browser.statusCode, 201, browser.body);
  const refused = await resize({ box: "custom", cpu: 1, memory_mib: 1024 });
  assert.equal(refused.statusCode, 409, refused.body);
  assert.match(refused.json().detail, /this machine's agents need at least 1 CPU and 2 GiB/);
  assert.deepEqual([isRunning(agentId), engine.killing], [true, []]);
});
