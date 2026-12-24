import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { getAgent } from "../../src/db/agents.js";
import type { Database } from "../../src/db/client.js";
import { insertInstance, newInstanceId, setInstanceState } from "../../src/db/instances.js";
import { getSchedule, type ScheduleRow } from "../../src/db/schedules.js";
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
import { ExportSandboxes } from "../helpers/live.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// Phase 6 of agent instances: a routine pinned to an instance runs on it alone, and one its
// instance's removal paused resumes only once an instance, or any, is picked for it.

const OWNER = {
  "X-Guilds-User": "user_operator",
  "X-Guilds-Org": "org_home",
  "content-type": "application/json",
};
const CAPS = { maxInstancesPerAgent: 3, maxPerMachine: undefined };
const WEEKLY = { cron: "0 9 * * 1" };

const dbName = uniqueDbName("agent_platform_instance_routines");
const previousStream = generationLive.streamCompletion;
/** While set, every model call waits for it: the instances generating stay busy. */
let hold: ReturnType<typeof deferred<void>> | null = null;

let database: Database;
let notes: NotesStore;
let app: FastifyInstance;
let loop: GenerationLoop;
let guildId: string;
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
  notes = new NotesStore(tempDir("guilds-pinned-notes-"), templatesRoot());
  const root = tempDir("guilds-pinned-ws-");
  await notes.ensureSystemPrompt();
  loop = generationLoop(database.pool, {
    mcp: mcpPool(database.pool),
    notes,
    workspaceRoot: root,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: new ExportSandboxes(root),
    artifacts: artifactStore(database.pool, notes.templates),
  });
  app = await routinesApp();
  const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: OWNER, payload: { name: "pinned-desk" } });
  assert.equal(guild.statusCode, 201, guild.body);
  guildId = String(guild.json().id);
  agentId = await newAgent("pinned-keeper");
  second = await addInstanceRow(agentId, 2);
});

afterEach(async () => {
  hold?.resolve();
  hold = null;
  await idle(agentId);
  // A test's routines do not fire on a later test's ticks.
  await database.pool.query("UPDATE schedules SET paused = true WHERE NOT paused");
});

after(async () => {
  generationLive.streamCompletion = previousStream;
  await loop.close();
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

/** The HTTP app over the test database, with the loop's routines. */
function routinesApp(): Promise<FastifyInstance> {
  return buildApp(database, {
    db: database.pool,
    notes,
    scripts: agentScripts(database.pool),
    schedules: agentSchedules(database.pool),
    generation: loop,
  });
}

async function newAgent(name: string): Promise<string> {
  const agent = await app.inject({
    method: "POST",
    url: `/api/guilds/${guildId}/agents`,
    headers: OWNER,
    payload: { name, config: { model: TEST_MODEL, browser: false } },
  });
  assert.equal(agent.statusCode, 201, agent.body);
  return String(agent.json().id);
}

/** An instance of the agent at `ordinal`, `ready` beside its primary on the same machine, in a free slot. */
async function addInstanceRow(owner: string, ordinal: number): Promise<InstanceId> {
  const primary = await getAgent(database.pool, owner);
  assert.ok(primary);
  const slots = await database.pool.query<{ free: number }>(
    "SELECT COALESCE(MAX(machine_slot), 0) + 1 AS free FROM agent_instances WHERE machine_id = $1",
    [primary.machine_id],
  );
  const id = newInstanceId();
  const machineSlot = Number(slots.rows[0]?.free);
  await insertInstance(
    database.pool,
    { id, agentId: owner, ordinal, machineId: primary.machine_id, machineSlot, state: "ready" },
    new Date(),
  );
  return id;
}

async function idle(owner: string): Promise<void> {
  for (let attempt = 0; attempt < 400 && loop.isAgentBusy(owner); attempt += 1) {
    await sleep(25);
  }
  assert.equal(loop.isAgentBusy(owner), false);
}

function createRoutine(owner: string, payload: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: `/api/agents/${owner}/schedules`,
    headers: OWNER,
    payload: { description: "Digest", instruction: "Write the digest.", ...WEEKLY, ...payload },
  });
}

async function newRoutine(owner: string, payload: Record<string, unknown> = {}): Promise<string> {
  const created = await createRoutine(owner, payload);
  assert.equal(created.statusCode, 201, created.body);
  return String(created.json().id);
}

function patchRoutine(owner: string, scheduleId: string, payload: Record<string, unknown>) {
  return app.inject({ method: "PATCH", url: `/api/agents/${owner}/schedules/${scheduleId}`, headers: OWNER, payload });
}

function trigger(owner: string, scheduleId: string) {
  return app.inject({
    method: "POST",
    url: `/api/agents/${owner}/schedules/${scheduleId}/trigger`,
    headers: { "X-Guilds-User": OWNER["X-Guilds-User"], "X-Guilds-Org": OWNER["X-Guilds-Org"] },
  });
}

/** Holds every generation and starts a direct run on `instanceId`, which stays busy until the hold goes. */
async function occupy(owner: string, instanceId: string): Promise<void> {
  hold ??= deferred<void>();
  const started = await app.inject({
    method: "POST",
    url: `/api/agents/${owner}/runs`,
    headers: OWNER,
    payload: { message: "busy", instance_id: instanceId },
  });
  assert.equal(started.statusCode, 202, started.body);
}

async function release(owner: string): Promise<void> {
  hold?.resolve();
  hold = null;
  await idle(owner);
}

async function scheduleOf(owner: string, scheduleId: string): Promise<ScheduleRow> {
  const row = await getSchedule(database.pool, owner, scheduleId);
  assert.ok(row);
  return row;
}

/** The routine as the agent's listing on `server` shows it. */
async function listed(owner: string, scheduleId: string, server: FastifyInstance = app): Promise<Record<string, unknown>> {
  const response = await server.inject({ method: "GET", url: `/api/agents/${owner}/schedules`, headers: OWNER });
  assert.equal(response.statusCode, 200, response.body);
  const items: Array<Record<string, unknown>> = response.json();
  const item = items.find((candidate) => candidate.id === scheduleId);
  assert.ok(item);
  return item;
}

/** The routine's runs, oldest first: the instance each ran on, and the occurrence it was for. */
async function routineRuns(scheduleId: string): Promise<Array<[string | null, string | null]>> {
  const result = await database.pool.query<{ instance_id: string | null; scheduled_for: string | null }>(
    "SELECT instance_id, scheduled_for FROM runs WHERE schedule_id = $1 ORDER BY created_at, id",
    [scheduleId],
  );
  return result.rows.map((row) => [row.instance_id, row.scheduled_for ? new Date(row.scheduled_for).toISOString() : null]);
}

/** A minute after the routine's next wake-up: the time a tick finds it due. */
async function dueTick(owner: string, scheduleId: string): Promise<Date> {
  return new Date(new Date((await scheduleOf(owner, scheduleId)).next_run_at).getTime() + 60_000);
}

/** The pinning fields of a routine item, in order. */
function pinOf(item: Record<string, unknown>): [unknown, unknown, unknown, unknown, unknown] {
  return [item.paused, item.instance_id, item.instance_ordinal, item.paused_reason, item.paused_instance_id];
}

test("a routine item names its instance, its ordinal, and why it is paused; a pin is logged as a change", { timeout: 60_000 }, async () => {
  const created = await createRoutine(agentId, {});
  assert.equal(created.statusCode, 201, created.body);
  assert.deepEqual(pinOf(created.json()), [false, null, null, null, null]);
  const scheduleId = String(created.json().id);

  const pinned = await patchRoutine(agentId, scheduleId, { instance_id: second });
  assert.equal(pinned.statusCode, 200, pinned.body);
  assert.deepEqual(pinOf(pinned.json()), [false, second, 2, null, null]);
  assert.deepEqual(pinOf(await listed(agentId, scheduleId)), [false, second, 2, null, null]);
  const guildList = await app.inject({ method: "GET", url: `/api/guilds/${guildId}/schedules`, headers: OWNER });
  const fromGuild: Array<Record<string, unknown>> = guildList.json();
  assert.equal(fromGuild.find((item) => item.id === scheduleId)?.instance_ordinal, 2);

  const kept = await patchRoutine(agentId, scheduleId, { description: "Renamed" });
  assert.equal(kept.json().instance_id, second, "a change that leaves instance_id out keeps the pin");
  const unpinned = await patchRoutine(agentId, scheduleId, { instance_id: null });
  assert.deepEqual(pinOf(unpinned.json()), [false, null, null, null, null]);

  const changes = await database.pool.query<{ summary: string }>(
    "SELECT summary FROM config_changes WHERE target_id = $1 ORDER BY created_at, id",
    [scheduleId],
  );
  assert.deepEqual(
    changes.rows.map((row) => row.summary),
    [`Created "Digest"`, `Changed the instance of "Digest"`, `Changed the description of "Renamed"`, `Changed the instance of "Renamed"`],
  );
});

test("a pinned occurrence stays due while its instance is busy and a sibling is free, then runs once on it", { timeout: 60_000 }, async () => {
  const scheduleId = await newRoutine(agentId);
  const pinned = await patchRoutine(agentId, scheduleId, { instance_id: second });
  assert.equal(pinned.statusCode, 200, pinned.body);
  const planned = await scheduleOf(agentId, scheduleId);
  const due = await dueTick(agentId, scheduleId);

  await occupy(agentId, second);
  await loop.runs.fireDueSchedules(due);
  assert.deepEqual(await routineRuns(scheduleId), [], "no run on the free primary");
  assert.equal(loop.generations.isInstanceBusy({ agentId, instanceId: agentId }), false);
  assert.equal((await scheduleOf(agentId, scheduleId)).next_run_at, planned.next_run_at, "the occurrence stays due");

  await release(agentId);
  await loop.runs.fireDueSchedules(due);
  await idle(agentId);
  await loop.runs.fireDueSchedules(due);
  await idle(agentId);
  assert.deepEqual(await routineRuns(scheduleId), [[second, new Date(planned.next_run_at).toISOString()]]);
});

test("a manual run of a pinned routine whose instance is busy is 409; an unpinned one takes the free sibling", { timeout: 60_000 }, async () => {
  const pinnedId = await newRoutine(agentId, { instance_id: second });
  const anyId = await newRoutine(agentId);
  await occupy(agentId, second);

  const refused = await trigger(agentId, pinnedId);
  assert.equal(refused.statusCode, 409, refused.body);
  const started = await trigger(agentId, anyId);
  assert.equal(started.statusCode, 201, started.body);
  await release(agentId);
  assert.deepEqual(await routineRuns(pinnedId), []);
  assert.deepEqual(await routineRuns(anyId), [[agentId, null]]);
});

test("a pin to another agent's, a removing, or a missing instance is 422", { timeout: 60_000 }, async () => {
  const neighbor = await newAgent("pinned-neighbor");
  const foreign = await addInstanceRow(neighbor, 2);
  const removing = await addInstanceRow(agentId, 3);
  await setInstanceState(database.pool, removing, "removing");
  const scheduleId = await newRoutine(agentId);
  const count = async () => (await database.pool.query("SELECT id FROM schedules WHERE agent_id = $1", [agentId])).rowCount;
  const routines = await count();
  for (const instanceId of [foreign, neighbor, removing, "inst_missing"]) {
    const created = await createRoutine(agentId, { instance_id: instanceId });
    assert.equal(created.statusCode, 422, created.body);
    const updated = await patchRoutine(agentId, scheduleId, { instance_id: instanceId });
    assert.equal(updated.statusCode, 422, updated.body);
  }
  assert.equal((await scheduleOf(agentId, scheduleId)).instance_id, null);
  assert.equal(await count(), routines, "no refused routine was created");
});

test("a removal pauses its routines until an instance or any is picked; a new instance at its ordinal does not take them", { timeout: 60_000 }, async () => {
  const owner = await newAgent("pinned-remover");
  const removed = await addInstanceRow(owner, 2);
  const toNew = await newRoutine(owner, { instance_id: removed });
  const toAny = await newRoutine(owner, { instance_id: removed });
  await loop.instances.remove(owner, removed);

  const pausedPin: [boolean, null, null, string, string] = [true, null, null, "instance_removed", removed];
  assert.deepEqual(pinOf(await listed(owner, toNew)), pausedPin);
  const plain = await patchRoutine(owner, toNew, { paused: false });
  assert.equal(plain.statusCode, 409, plain.body);
  assert.match(String(plain.json().detail), /pick an instance or Any to resume this routine/);
  const edited = await patchRoutine(owner, toNew, { description: "Still paused" });
  assert.equal(edited.statusCode, 200, edited.body);
  assert.deepEqual(pinOf(edited.json()), pausedPin, "an edit that does not resume keeps the reason");

  const restarted = await routinesApp();
  try {
    assert.deepEqual(pinOf(await listed(owner, toAny, restarted)), pausedPin, "the pause and its reason survive a restart");
  } finally {
    await restarted.close();
  }

  const added = await loop.instances.add(owner, 2, CAPS);
  assert.notEqual(added.id, removed);
  assert.deepEqual(pinOf(await listed(owner, toNew)), pausedPin);

  const resumed = await patchRoutine(owner, toNew, { paused: false, instance_id: added.id });
  assert.equal(resumed.statusCode, 200, resumed.body);
  assert.deepEqual(pinOf(resumed.json()), [false, added.id, 2, null, removed]);
  const anyResumed = await patchRoutine(owner, toAny, { paused: false, instance_id: null });
  assert.equal(anyResumed.statusCode, 200, anyResumed.body);
  assert.deepEqual(pinOf(anyResumed.json()), [false, null, null, null, removed]);

  const planned = [await scheduleOf(owner, toNew), await scheduleOf(owner, toAny)];
  for (const row of planned) {
    assert.ok(new Date(row.next_run_at).getTime() > Date.now(), "the resume plans the next occurrence from now");
  }
  const due = await dueTick(owner, toNew);
  await loop.runs.fireDueSchedules(due);
  await idle(owner);
  await loop.runs.fireDueSchedules(due);
  await idle(owner);
  const occurrence = (row: ScheduleRow | undefined) => new Date(String(row?.next_run_at)).toISOString();
  assert.deepEqual(await routineRuns(toNew), [[added.id, occurrence(planned[0])]]);
  assert.deepEqual(await routineRuns(toAny), [[owner, occurrence(planned[1])]]);
});
