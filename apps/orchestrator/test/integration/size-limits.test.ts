import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { getAgent } from "../../src/db/agents.js";
import type { Database } from "../../src/db/client.js";
import { insertInstance, newInstanceId, setInstanceWorkspaceMib } from "../../src/db/instances.js";
import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import type { MachineItem } from "../../src/machines/service.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { generationLive } from "../../src/generation/completion.js";
import { sleep } from "../../src/lib/event.js";
import { completionReply } from "../helpers/generation.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { ExportSandboxes } from "../helpers/live.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// A setting the database stores or sums in a type that has a largest value is refused above it
// where it is sent. An agent that has a larger one stored runs as it did, and every list that reads
// the settings still answers.

const HEADERS = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home", "content-type": "application/json" };
const MACHINES = "/api/orgs/org_home/machines";
const LARGEST = 2_147_483_647;
const dbName = uniqueDbName("size_limits");
const previousStream = generationLive.streamCompletion;

let database: Database;
let app: FastifyInstance;
let loop: GenerationLoop;
let guildId: string;
let agentId: string;
let machineId: string;
let modelCalls = 0;

before(async () => {
  generationLive.streamCompletion = async function* stream() {
    modelCalls += 1;
    yield ["done", completionReply("done")];
  };
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  database = await connect(await createIsolatedDatabase(dbName));
  const db = database.pool;
  await connectModelProvider(db, "org_home", "deepinfra");
  const notes = new NotesStore(tempDir("guilds-sizes-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const workspaceRoot = tempDir("guilds-sizes-ws-");
  loop = generationLoop(db, {
    mcp: mcpPool(db), notes, workspaceRoot, harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: new ExportSandboxes(workspaceRoot), artifacts: artifactStore(db, notes.templates),
  });
  app = await buildApp(database, { db, notes, scripts: agentScripts(db), schedules: agentSchedules(db), generation: loop });
  guildId = (await send("POST", "/api/guilds", { name: "sizes" })).json().id;
  const agent = (await send("POST", `/api/guilds/${guildId}/agents`, { name: "large", config: { model: TEST_MODEL } })).json();
  agentId = agent.id;
  machineId = agent.machine_id;
});

after(async () => {
  generationLive.streamCompletion = previousStream;
  await loop.close();
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

function send(method: "GET" | "PATCH" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) {
  return app.inject({ method, url, headers: HEADERS, ...(payload ? { payload } : {}) });
}

async function untilIdle(id: string): Promise<void> {
  for (let attempt = 0; attempt < 400 && loop.isAgentBusy(id); attempt += 1) await sleep(10);
  assert.equal(loop.isAgentBusy(id), false);
}

/** Each number a setting is given, as the request that sets it. */
function settings(value: number) {
  return {
    max_workspace_mib: () => send("PUT", `/api/agents/${agentId}/config`, { config: { model: TEST_MODEL, max_workspace_mib: value } }),
    "a machine's max_workspace_mib": () => send("PATCH", `${MACHINES}/${machineId}`, { max_workspace_mib: value }),
    max_agents: () => send("PUT", `/api/guilds/${guildId}`, { max_agents: value }),
    keep_tool_result_generations: () => send("PUT", `/api/guilds/${guildId}`, { keep_tool_result_generations: value }),
    agent_message_limit: () => send("PUT", `/api/guilds/${guildId}/group-chat`, { agent_message_limit: value }),
  };
}

/** A new agent of the guild with `config`. */
function createAgent(name: string, config: Record<string, unknown>) {
  return send("POST", `/api/guilds/${guildId}/agents`, { name, config: { model: TEST_MODEL, ...config } });
}

test("a setting takes the largest number the database stores, and one more is refused where it is sent", async () => {
  for (const [name, set] of Object.entries(settings(LARGEST + 1))) {
    const refused = await set();
    assert.equal(refused.statusCode, 422, `${name}: ${refused.body}`);
    assert.match(refused.json().detail, /must be at most 2147483647/, name);
  }
  for (const [name, set] of Object.entries(settings(LARGEST))) {
    const taken = await set();
    assert.equal(taken.statusCode, 200, `${name}: ${taken.body}`);
  }
});

test("the machine list and the agent sum homes that are each the largest a home can be", async () => {
  const db = database.pool;
  const second = newInstanceId();
  await insertInstance(db, { id: second, agentId, ordinal: 2, machineId, state: "ready" }, new Date());
  await send("PUT", `/api/agents/${agentId}/config`, { config: { model: TEST_MODEL, max_workspace_mib: LARGEST } });
  for (const id of [primaryInstanceId(agentId), second]) {
    await setInstanceWorkspaceMib(db, id, LARGEST);
  }
  const listed = await send("GET", MACHINES);
  assert.equal(listed.statusCode, 200, listed.body);
  const machine = (listed.json() as MachineItem[]).find((item) => item.id === machineId);
  assert.deepEqual([machine?.workspace_mib, machine?.allocated_workspace_mib], [2 * LARGEST, 2 * LARGEST]);
  assert.equal((await getAgent(db, agentId))?.workspace_mib, 2 * LARGEST);
  // The machine has room again.
  for (const id of [primaryInstanceId(agentId), second]) {
    await setInstanceWorkspaceMib(db, id, 1);
  }
});

test("a setting nothing stores in a bounded type takes any positive integer", async () => {
  const config = { max_input_tokens: 3_000_000_000, max_steps: 3_000_000_000, keep_tool_result_generations: 3_000_000_000 };
  const created = await createAgent("budget", config);
  assert.equal(created.statusCode, 201, created.body);
  assert.partialDeepStrictEqual(created.json().config, config);
  assert.equal((await createAgent("disk", { max_workspace_mib: LARGEST + 1 })).statusCode, 422);
});

test("an agent whose stored settings are larger than a write takes generates, wakes and is listed", async () => {
  const created = (await createAgent("stored", { browser: true })).json();
  const stored = { ...created.config, max_input_tokens: 3_000_000_000, max_workspace_mib: 1e300, max_turn_minutes: 1e300 };
  const id = String(created.id);
  await database.pool.query("UPDATE agents SET config = $2 WHERE id = $1", [id, JSON.stringify(stored)]);

  const listed = await send("GET", MACHINES);
  assert.equal(listed.statusCode, 200, listed.body);
  const allocated = (listed.json() as MachineItem[]).find((item) => item.id === created.machine_id)?.allocated_workspace_mib;
  assert.ok(allocated !== undefined && allocated >= LARGEST);
  assert.equal((await send("GET", `/api/agents/${id}/browser`)).statusCode, 200);
  assert.equal((await send("POST", `/api/agents/${id}/cli`, {})).statusCode, 200);
  // The check reaches the container, where these tests have no helper to answer it.
  const checked = await send("POST", `/api/agents/${id}/harness/check`, { harness: "codex" });
  assert.equal(checked.json().detail, "code helper failed");
  const started = await send("POST", `/api/agents/${id}/runs`, { message: "go" });
  assert.equal(started.statusCode, 202, started.body);
  await untilIdle(id);
  const run = await send("GET", `/api/runs/${started.json().id}`);
  assert.deepEqual([run.json().errors, modelCalls], [[], 1]);
});
