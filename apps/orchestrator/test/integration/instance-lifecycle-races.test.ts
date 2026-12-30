import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import type { Database } from "../../src/db/client.js";
import { insertInstance, newInstanceId } from "../../src/db/instances.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { deferred } from "../helpers/generation.js";
import { blockedOnLifecycle } from "../helpers/lifecycle.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { SandboxEngine } from "../helpers/sandbox-engine.js";
import { until } from "../helpers/until.js";

// Work that starts an instance while an operation replaces or removes its home: it waits for the
// operation, and finds the instance as the operation left it.

const OWNER = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const JSON_OWNER = { ...OWNER, "content-type": "application/json" };
const dbName = uniqueDbName("agent_platform_lifecycle_races");
const engine = new SandboxEngine();
const root = tempDir("guilds-races-ws-");

let database: Database;
let app: FastifyInstance;
let loop: GenerationLoop;
let guildId: string;

before(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  database = await connect(await createIsolatedDatabase(dbName));
  const db = database.pool;
  await connectModelProvider(db, "org_home", "deepinfra");
  const notes = new NotesStore(tempDir("guilds-races-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  loop = generationLoop(db, {
    mcp: mcpPool(db),
    notes,
    workspaceRoot: root,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: await engine.provider({ workspaceRoot: root }),
    artifacts: artifactStore(db, notes.templates),
  });
  app = await buildApp(database, { db, notes, scripts: agentScripts(db), schedules: agentSchedules(db), generation: loop });
  const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: JSON_OWNER, payload: { name: "races" } });
  guildId = String(guild.json().id);
});

after(async () => {
  await loop.close();
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

/** An agent with a browser, its instance running. */
async function runningAgent(name: string): Promise<{ agentId: string; machineId: string }> {
  const created = await app.inject({
    method: "POST", url: `/api/guilds/${guildId}/agents`, headers: JSON_OWNER,
    payload: { name, config: { model: TEST_MODEL, browser: true } },
  });
  assert.equal(created.statusCode, 201, created.body);
  const agentId = String(created.json().id);
  await checkHarness(agentId);
  assert.ok(engine.containers.some((container) => container.id === agentId));
  return { agentId, machineId: String(created.json().machine_id) };
}

/** The operator's harness check, which wakes the agent's primary; its status. */
async function checkHarness(agentId: string): Promise<number> {
  const checked = await app.inject({
    method: "POST", url: `/api/agents/${agentId}/harness/check`, headers: JSON_OWNER, payload: { harness: "codex" },
  });
  return checked.statusCode;
}

/** Holds every kill the server is asked for until the gate opens, at the end of the test at the latest. */
function heldKills(t: TestContext): { resolve: () => void } {
  const gate = deferred();
  engine.killGate = gate.promise;
  t.after(() => {
    engine.killGate = null;
    gate.resolve();
  });
  return gate;
}

/** Waits until the server was asked to kill the container `id`. */
async function killOf(id: string): Promise<void> {
  await until(`a kill of ${id}`, () => engine.killing.includes(id));
}

test("work that wakes an agent being deleted waits for the deletion and starts nothing", async (t) => {
  const { agentId, machineId } = await runningAgent("deleted");
  const gate = heldKills(t);
  engine.killing = [];
  const created = engine.created.length;
  const deleting = app.inject({ method: "DELETE", url: `/api/agents/${agentId}`, headers: OWNER });
  await killOf(agentId);
  const checking = await blockedOnLifecycle(t, { generations: loop.generations, agentId }, () => checkHarness(agentId));
  gate.resolve();
  engine.killGate = null;
  assert.equal((await deleting).statusCode, 204);
  assert.equal(await checking.result, 404);
  assert.equal(engine.created.length, created);
  assert.deepEqual(engine.containers, []);
  assert.equal(existsSync(path.join(root, machineId, agentId)), false);
});

test("work that wakes an instance during a login copy waits for the copy", async (t) => {
  const { agentId, machineId } = await runningAgent("copied");
  const second = newInstanceId();
  await insertInstance(database.pool, { id: second, agentId, ordinal: 2, machineId, state: "ready" }, new Date());
  await loop.machines.withInstance(agentId, second, async () => undefined);
  const gate = heldKills(t);
  engine.killing = [];
  const created = engine.created.length;
  const copying = app.inject({
    method: "POST", url: `/api/agents/${agentId}/instances/${second}/logins`, headers: JSON_OWNER,
    payload: { source_instance_id: agentId, browser: true },
  });
  await killOf(agentId);
  const checking = await blockedOnLifecycle(t, { generations: loop.generations, agentId }, () => checkHarness(agentId));
  // The source is stopped and its destination is not: the copy is still to come.
  const last = heldKills(t);
  gate.resolve();
  await killOf(second);
  assert.equal(checking.hasLock(), false, "the copy keeps the lock from its first stop to its last");
  assert.equal(engine.created.length, created, "the source does not start before its profile is copied");
  engine.killGate = null;
  last.resolve();
  const copied = await copying;
  assert.equal(copied.statusCode, 204, copied.body);
  await checking.result;
  assert.equal(engine.created.length, created + 1);
  assert.equal(engine.created.at(-1)?.metadata.instance_id, agentId);
});
