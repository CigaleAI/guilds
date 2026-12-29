import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import type { Database } from "../../src/db/client.js";
import { insertGuild } from "../../src/db/guilds.js";
import { deleteRuntime, saveRuntime } from "../../src/db/runtimes.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import { assignMachine } from "../../src/machines/placement.js";
import type { MachineItem } from "../../src/machines/service.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { addTestAgent } from "../helpers/agents.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { agentConfig } from "../helpers/generation.js";
import { ExportSandboxes } from "../helpers/live.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// A machine a private guild's agent is on, stores its home or runs its container takes no agent
// from a user who cannot see that guild, through any request that places one (SEC-26).

const HEADERS = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home", "content-type": "application/json" };
const MACHINES = "/api/orgs/org_home/machines";
const EVE = "eve";
const dbName = uniqueDbName("private_guild_placement");

let database: Database;
let app: FastifyInstance;
let loop: GenerationLoop;
let guildId: string;
let agentId: string;
let elsewhere: string;

before(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  database = await connect(await createIsolatedDatabase(dbName));
  const db = database.pool;
  await connectModelProvider(db, "org_home", "deepinfra");
  const notes = new NotesStore(tempDir("guilds-placement-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const workspaceRoot = tempDir("guilds-placement-ws-");
  loop = generationLoop(db, {
    mcp: mcpPool(db), notes, workspaceRoot, harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: new ExportSandboxes(workspaceRoot), artifacts: artifactStore(db, notes.templates),
  });
  app = await buildApp(database, { db, notes, scripts: agentScripts(db), schedules: agentSchedules(db), generation: loop });
  guildId = (await send("POST", "/api/guilds", { name: "open" })).json().id;
  const agent = await place("resident");
  assert.equal(agent.statusCode, 201, agent.body);
  agentId = agent.json().id;
  await insertGuild(db, { guildId: "guild_vault", name: "vault", orgId: "org_home", visibility: "private" }, new Date());
  await addTestAgent(db, "org_home", { agentId: EVE, guildId: "guild_vault", name: EVE, config: agentConfig() });
  elsewhere = await addMachine("elsewhere");
});

after(async () => {
  await loop.close();
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

function send(method: "GET" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) {
  return app.inject({ method, url, headers: HEADERS, ...(payload ? { payload } : {}) });
}

/** Creates an agent of the guild the user sees, on the machine named. */
function place(name: string, machineId?: string) {
  return send("POST", `/api/guilds/${guildId}/agents`, {
    name, config: { model: TEST_MODEL }, ...(machineId ? { machine_id: machineId } : {}),
  });
}

async function addMachine(name: string): Promise<string> {
  const created = await send("POST", MACHINES, { name });
  assert.equal(created.statusCode, 201, created.body);
  return created.json().id;
}

async function listed(machineId: string): Promise<MachineItem | undefined> {
  const machines: MachineItem[] = (await send("GET", MACHINES)).json();
  return machines.find((machine) => machine.id === machineId);
}

/** Every request that places an agent on the machine is refused, for the private guild's agent there. */
async function refusesPlacements(machineId: string): Promise<void> {
  const config = (await send("GET", `/api/agents/${agentId}`)).json().config;
  for (const refused of [
    await place("newcomer", machineId),
    await send("PUT", `/api/agents/${agentId}/machine`, { machine_id: machineId }),
    await send("PUT", `/api/agents/${agentId}/config`, { config, machine_id: machineId }),
  ]) {
    assert.equal(refused.statusCode, 403, refused.body);
    assert.match(refused.json().detail, /a guild you cannot see/);
  }
}

test("a machine takes no agent beside a private guild's while one is on it, has its home there, or runs there", async () => {
  const db = database.pool;
  const first = await addMachine("first");
  await assignMachine(db, EVE, first);
  await db.query("UPDATE agent_instances SET home_machine_id = $2 WHERE agent_id = $1", [EVE, first]);
  await refusesPlacements(first);
  const placed = await listed(first);
  assert.deepEqual([placed?.agents, placed?.hidden_agents, placed?.hidden_instances], [[], 1, 1]);

  // Its home stays on the machine it leaves.
  await assignMachine(db, EVE, elsewhere);
  await refusesPlacements(first);
  const stores = await listed(first);
  assert.deepEqual([stores?.hidden_agents, stores?.hidden_instances, stores?.planned_mib], [1, 0, 0]);

  // Its container keeps the pool of the machine it started on.
  const pool = await addMachine("pool");
  await saveRuntime(db, { instance_id: primaryInstanceId(EVE), machine_id: pool, state: "running", creation: "rt_eve" });
  await refusesPlacements(pool);
  assert.equal((await listed(pool))?.hidden_agents, 1);

  await deleteRuntime(db, primaryInstanceId(EVE));
  assert.equal((await listed(pool))?.hidden_agents, 0);
  assert.equal((await place("neighbour", pool)).statusCode, 201);
});

test("the machine list says what ties each visible agent to a machine, and counts the instances it has on it alone", async () => {
  const before = (await send("GET", `/api/agents/${agentId}`)).json().machine_id;
  const target = await addMachine("target");
  const moved = await send("PUT", `/api/agents/${agentId}/machine`, { machine_id: target });
  assert.equal(moved.statusCode, 200, moved.body);
  const tieOf = async (machineId: string) => {
    const agent = (await listed(machineId))?.agents.find((item) => item.id === agentId);
    return [agent?.tie, agent?.instances];
  };
  assert.deepEqual([await tieOf(before), await tieOf(target)], [["home", 0], ["placed", 1]]);
});
