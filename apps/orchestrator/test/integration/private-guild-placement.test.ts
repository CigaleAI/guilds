import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import type { Database } from "../../src/db/client.js";
import { insertGuild } from "../../src/db/guilds.js";
import { listAgents } from "../../src/db/agents.js";
import { deleteRuntime, saveRuntime } from "../../src/db/runtimes.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import { assignMachine } from "../../src/machines/placement.js";
import type { MachineItem } from "../../src/machines/service.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { OPEN_POLICY } from "../../src/policy/index.js";
import type { ExecutionTargets } from "../../src/policy/targets.js";
import { recipeApply } from "../../src/recipes/apply.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { addTestAgent } from "../helpers/agents.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { agentConfig, deferred } from "../helpers/generation.js";
import { ExportSandboxes } from "../helpers/live.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { until } from "../helpers/until.js";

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
/** Runs in the transaction of a request that places something, before it locks the machines. */
let beforeWrite: () => Promise<void> = async () => undefined;

/** One target, every machine of the organisation in it. */
const targets: ExecutionTargets = {
  async resolve(db, { orgId }, mode) {
    if (mode === "write") {
      await beforeWrite();
    }
    const { rows } = await db.query<{ id: string }>("SELECT id FROM machines WHERE org_id = $1", [orgId]);
    return { orgId, id: "box", machineIds: rows.map((row) => row.id) };
  },
  bind: async () => undefined,
};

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
  const services = { db, notes, artifacts: artifactStore(db, notes.templates), scripts: agentScripts(db), schedules: agentSchedules(db) };
  const policy = { ...OPEN_POLICY, targets };
  const apply = recipeApply({ ...services, registry: null, policy });
  app = await buildApp(database, { ...services, apply, policy, generation: loop });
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

/**
 * The answer to `request`, whose checks pass before the private guild's agent is placed on the
 * machine: that placement's transaction opens as the request comes to write its own, and commits
 * once the request waits for it.
 */
async function overtaken(machineId: string, request: () => ReturnType<typeof send>) {
  const holder = await database.pool.connect();
  const opened = deferred<void>();
  beforeWrite = async () => {
    beforeWrite = async () => undefined;
    await holder.query("BEGIN");
    assert.equal(await assignMachine(holder, EVE, machineId), true);
    opened.resolve();
  };
  try {
    const [answer] = await Promise.all([request(), opened.promise.then(async () => {
      const { rows } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await until("the request waits for the placement before it", async () => {
        const waiting = await database.pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))",
          [rows[0]?.pid],
        );
        return waiting.rows.length > 0;
      });
      await holder.query("COMMIT");
    })]);
    return answer;
  } finally {
    holder.release();
  }
}

test("a placement decided while a private guild's agent is placed on the same machine is refused once that one is in", async () => {
  const config = (await send("GET", `/api/agents/${agentId}`)).json().config;
  const home = (await send("GET", `/api/agents/${agentId}`)).json().machine_id;
  const captured = await send("POST", `/api/guilds/${guildId}/recipes`, {});
  assert.equal(captured.statusCode, 201, captured.body);
  const roles: Array<{ role: string }> = captured.json().body.roles;
  const names = roles.map(({ role }, index) => ({ role, name: `late-${index}` }));
  const recipe = `/api/recipes/${captured.json().id}`;
  assert.equal((await send("POST", `${recipe}/validate`, {})).statusCode, 200);
  assert.equal((await send("POST", `${recipe}/publish`, {})).statusCode, 200);
  const placements: Array<[string, (machineId: string) => ReturnType<typeof send>]> = [
    ["create", (machineId) => place("latecomer", machineId)],
    ["move", (machineId) => send("PUT", `/api/agents/${agentId}/machine`, { machine_id: machineId })],
    ["config", (machineId) => send("PUT", `/api/agents/${agentId}/config`, { config, machine_id: machineId })],
    ["recipe", (machineId) => send("POST", `${recipe}/apply`, { guild_name: "late-guild", names, machine_id: machineId })],
  ];
  for (const [name, request] of placements) {
    const machineId = await addMachine(`contested-${name}`);
    const refused = await overtaken(machineId, () => request(machineId));
    assert.equal(refused.statusCode, 403, `${name}: ${refused.body}`);
    assert.match(refused.body, /a guild you cannot see/, name);
    const { rows } = await database.pool.query("SELECT id FROM agents WHERE machine_id = $1", [machineId]);
    assert.deepEqual(rows, [{ id: EVE }], name);
  }
  assert.equal((await send("GET", `/api/agents/${agentId}`)).json().machine_id, home);
  assert.equal((await listAgents(database.pool, guildId)).some((agent) => agent.name === "latecomer"), false);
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
