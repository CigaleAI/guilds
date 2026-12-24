import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { AdmissionCoordinator } from "../../src/admission/coordinator.js";
import { getAgent, markHarnessLogin } from "../../src/db/agents.js";
import { getOpenBlockingIssue } from "../../src/db/blocking-issues.js";
import type { Database } from "../../src/db/client.js";
import { insertGuild } from "../../src/db/guilds.js";
import { insertInstance, newInstanceId } from "../../src/db/instances.js";
import { ActiveGenerations, activeGenerationsDatabase } from "../../src/generation/active-generations.js";
import { generationLive } from "../../src/generation/completion.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { sleep } from "../../src/lib/event.js";
import { primaryInstanceId, type InstanceId } from "../../src/lib/instance-ids.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { OPEN_POLICY } from "../../src/policy/index.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { connect } from "../../src/seed/connect.js";
import { addTestAgent } from "../helpers/agents.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { agentConfig, completionReply, deferred } from "../helpers/generation.js";
import { ExportSandboxes } from "../helpers/live.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// Phase 5 of agent instances: work goes to the first eligible available instance, an operator may
// pick one, and a busy instance refuses what is addressed to it while another takes new work.

const OWNER = {
  "X-Guilds-User": "user_operator",
  "X-Guilds-Org": "org_home",
  "content-type": "application/json",
};

const dbName = uniqueDbName("agent_platform_instance_dispatch");
const previousStream = generationLive.streamCompletion;
/** While set, every model call waits for it: the instances generating stay busy. */
let hold: ReturnType<typeof deferred<void>> | null = null;

let database: Database;
let app: FastifyInstance;
let loop: GenerationLoop;
let agentId: string;
let second: InstanceId;

before(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  generationLive.streamCompletion = async function* stream() {
    if (hold !== null) {
      await hold.promise;
    }
    yield ["done", completionReply("done")];
  };
  database = await connect(await createIsolatedDatabase(dbName));
  await connectModelProvider(database.pool, "org_home", "deepinfra");
  const notes = new NotesStore(tempDir("guilds-dispatch-notes-"), templatesRoot());
  const root = tempDir("guilds-dispatch-ws-");
  await notes.ensureSystemPrompt();
  loop = generationLoop(database.pool, {
    mcp: mcpPool(database.pool),
    notes,
    workspaceRoot: root,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: new ExportSandboxes(root),
    artifacts: artifactStore(database.pool, notes.templates),
  });
  app = await buildApp(database, {
    db: database.pool,
    notes,
    scripts: agentScripts(database.pool),
    schedules: agentSchedules(database.pool),
    generation: loop,
  });
  const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: OWNER, payload: { name: "dispatch-desk" } });
  assert.equal(guild.statusCode, 201, guild.body);
  const agent = await app.inject({
    method: "POST",
    url: `/api/guilds/${guild.json().id}/agents`,
    headers: OWNER,
    payload: { name: "dispatcher", config: { model: TEST_MODEL, browser: false } },
  });
  assert.equal(agent.statusCode, 201, agent.body);
  agentId = String(agent.json().id);
  second = await addSecondInstance(agentId);
});

afterEach(async () => {
  hold?.resolve();
  hold = null;
  await idle();
});

after(async () => {
  generationLive.streamCompletion = previousStream;
  await loop.close();
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

/** A second `ready` instance of the agent, beside its primary on the same machine. */
async function addSecondInstance(owner: string): Promise<InstanceId> {
  const primary = await getAgent(database.pool, owner);
  assert.ok(primary);
  const id = newInstanceId();
  await insertInstance(
    database.pool,
    { id, agentId: owner, ordinal: 2, machineId: primary.machine_id, machineSlot: primary.machine_slot + 5, state: "ready" },
    new Date(),
  );
  return id;
}

async function idle(): Promise<void> {
  for (let attempt = 0; attempt < 400 && loop.isAgentBusy(agentId); attempt += 1) {
    await sleep(25);
  }
  assert.equal(loop.isAgentBusy(agentId), false);
}

function startRun(payload: Record<string, unknown>) {
  return app.inject({ method: "POST", url: `/api/agents/${agentId}/runs`, headers: OWNER, payload });
}

async function instanceOfRun(runId: string): Promise<string> {
  const result = await database.pool.query<{ instance_id: string }>("SELECT instance_id FROM runs WHERE id = $1", [runId]);
  return String(result.rows[0]?.instance_id);
}

test("two instances take two generations; a third is refused, and a message to a busy run's instance is 409 while another is free", { timeout: 60_000 }, async () => {
  hold = deferred<void>();
  const first = await startRun({ message: "first" });
  assert.equal(first.statusCode, 202, first.body);
  const firstRun = String(first.json().id);
  assert.equal(await instanceOfRun(firstRun), agentId, "the primary, lowest ordinal, takes the first");
  assert.equal(loop.generations.isInstanceBusy({ agentId, instanceId: second }), false);

  const busyMessage = await app.inject({
    method: "POST",
    url: `/api/runs/${firstRun}/messages`,
    headers: OWNER,
    payload: { content: "more" },
  });
  assert.equal(busyMessage.statusCode, 409, busyMessage.body);

  const secondRun = await startRun({ message: "second" });
  assert.equal(secondRun.statusCode, 202, secondRun.body);
  assert.equal(await instanceOfRun(String(secondRun.json().id)), second);

  const third = await startRun({ message: "third" });
  assert.equal(third.statusCode, 409, third.body);
  assert.match(String(third.json().detail), /already generating/);
  const runs = await database.pool.query("SELECT id FROM runs WHERE agent_id = $1", [agentId]);
  assert.equal(runs.rowCount, 2, "the refused run was not created");
});

test("an operator's pick takes the run to that instance; a busy or unknown pick is refused", { timeout: 60_000 }, async () => {
  const picked = await startRun({ message: "on two", instance_id: second });
  assert.equal(picked.statusCode, 202, picked.body);
  assert.equal(await instanceOfRun(String(picked.json().id)), second);
  await idle();
  const listed = await app.inject({ method: "GET", url: `/api/agents/${agentId}/runs`, headers: OWNER });
  const entry = listed.json().find((run: { id: string }) => run.id === picked.json().id);
  assert.equal(entry.instance_id, second, "the run list names the run's instance");
  assert.equal(entry.instance_ordinal, 2);

  hold = deferred<void>();
  const busy = await startRun({ message: "hold two", instance_id: second });
  assert.equal(busy.statusCode, 202, busy.body);
  const refused = await startRun({ message: "again two", instance_id: second });
  assert.equal(refused.statusCode, 409, refused.body);
  const unknown = await startRun({ message: "nowhere", instance_id: "inst_missing" });
  assert.equal(unknown.statusCode, 404, unknown.body);
});

test("a run opened without a message goes to the ready instance with the fewest active runs", { timeout: 60_000 }, async () => {
  await database.pool.query("UPDATE runs SET status = 'completed' WHERE agent_id = $1", [agentId]);
  const a = await startRun({});
  assert.equal(a.statusCode, 201, a.body);
  assert.equal(await instanceOfRun(String(a.json().id)), agentId);
  const b = await startRun({});
  assert.equal(b.statusCode, 201, b.body);
  assert.equal(await instanceOfRun(String(b.json().id)), second, "the primary already waits on one");
});

test("a subscription agent's instance whose login check failed is passed over, with no blocking issue", { timeout: 60_000 }, async () => {
  const now = new Date();
  await insertGuild(database.pool, { guildId: "guild_logins", name: "logins", orgId: "org_home" }, now);
  const owner = "a_logins";
  await addTestAgent(
    database.pool,
    "org_home",
    { agentId: owner, guildId: "guild_logins", name: "subscriber", config: agentConfig() },
    now,
  );
  // A subscription agent's placement needs a larger machine; dispatch reads only its config.
  await database.pool.query(`UPDATE agents SET config = config || '{"model": null, "harness": "codex"}'::jsonb WHERE id = $1`, [owner]);
  const other = await addSecondInstance(owner);
  const generations = new ActiveGenerations(activeGenerationsDatabase(database.pool), new AdmissionCoordinator(), OPEN_POLICY);

  // Neither has a login: the first available takes the work and fails as a lone instance would.
  assert.equal(await generations.dispatchInstance(owner), owner);
  await markHarnessLogin(database.pool, other, { harness: "codex", account: null }, now);
  assert.equal(await generations.dispatchInstance(owner), other, "the primary's failed check passes it over");
  assert.equal(await getOpenBlockingIssue(database.pool, owner), null);

  const claim = generations.claim([{ agentId: owner, instanceId: other, guildId: "guild_logins", machineId: null }], "r_held");
  assert.ok(claim);
  assert.equal(await generations.dispatchInstance(owner), owner, "with the eligible one claimed, the first available takes it");
  generations.release(claim);
  await markHarnessLogin(database.pool, primaryInstanceId(owner), { harness: "codex", account: null }, now);
  assert.equal(await generations.dispatchInstance(owner), owner, "both eligible: lowest ordinal first");
});

test("the agent's instances list each one's ordinal, state and whether it generates; a run names its instance", { timeout: 60_000 }, async () => {
  hold = deferred<void>();
  const started = await startRun({ message: "on two", instance_id: second });
  assert.equal(started.statusCode, 202, started.body);
  assert.equal(started.json().instance_id, second);
  assert.equal(started.json().instance_ordinal, 2);
  const listed = await app.inject({ method: "GET", url: `/api/agents/${agentId}/instances`, headers: OWNER });
  assert.equal(listed.statusCode, 200, listed.body);
  const body = listed.json() as { instances: Array<Record<string, unknown>>; max_instances: number };
  assert.deepEqual(
    body.instances.map((instance) => [instance.id, instance.ordinal, instance.state, instance.generating]),
    [
      [agentId, 1, "ready", false],
      [second, 2, "ready", true],
    ],
  );
  assert.equal(body.max_instances, 1, "the default policy allows one");
  const stranger = await app.inject({
    method: "GET",
    url: `/api/agents/${agentId}/instances`,
    headers: { "X-Guilds-User": "user_stranger", "X-Guilds-Org": "org_home" },
  });
  assert.ok([401, 403, 404].includes(stranger.statusCode), stranger.body);
});
