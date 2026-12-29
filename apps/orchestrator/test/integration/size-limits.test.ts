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
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { ExportSandboxes } from "../helpers/live.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// The largest number a setting takes is one the database stores and sums: a larger one is refused
// where it is sent, and every list that reads the settings still answers with them at the largest.

const HEADERS = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home", "content-type": "application/json" };
const MACHINES = "/api/orgs/org_home/machines";
const LARGEST = 2_147_483_647;
const dbName = uniqueDbName("size_limits");

let database: Database;
let app: FastifyInstance;
let loop: GenerationLoop;
let guildId: string;
let agentId: string;
let machineId: string;

before(async () => {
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
  await loop.close();
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

function send(method: "GET" | "PATCH" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) {
  return app.inject({ method, url, headers: HEADERS, ...(payload ? { payload } : {}) });
}

/** Each number a setting is given, as the request that sets it. */
function settings(value: number) {
  return {
    max_workspace_mib: () => send("PUT", `/api/agents/${agentId}/config`, { config: { model: TEST_MODEL, max_workspace_mib: value } }),
    max_steps: () => send("PUT", `/api/agents/${agentId}/config`, { config: { model: TEST_MODEL, max_steps: value } }),
    "a machine's max_workspace_mib": () => send("PATCH", `${MACHINES}/${machineId}`, { max_workspace_mib: value }),
    max_agents: () => send("PUT", `/api/guilds/${guildId}`, { max_agents: value }),
    keep_tool_result_generations: () => send("PUT", `/api/guilds/${guildId}`, { keep_tool_result_generations: value }),
    agent_message_limit: () => send("PUT", `/api/guilds/${guildId}/group-chat`, { agent_message_limit: value }),
  };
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
});
