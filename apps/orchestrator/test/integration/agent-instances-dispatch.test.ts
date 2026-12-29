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
import { getSchedule } from "../../src/db/schedules.js";
import { DeliveryBusyError } from "../../src/groupchat/delivery.js";
import { ActiveGenerations, activeGenerationsDatabase, ROUTINE_RUNNING } from "../../src/generation/active-generations.js";
import { RunRequestError } from "../../src/generation/errors.js";
import { generationLive } from "../../src/generation/completion.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { sleep } from "../../src/lib/event.js";
import { primaryInstanceId, type InstanceId } from "../../src/lib/instance-ids.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { OPEN_POLICY } from "../../src/policy/index.js";
import { MountedWorkspace } from "../../src/sandbox/workspace.js";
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
const admission = new AdmissionCoordinator();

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
    admission,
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

/** A second `ready` instance of the agent, beside its primary on the same machine. */
async function addSecondInstance(owner: string, ordinal = 2): Promise<InstanceId> {
  const primary = await getAgent(database.pool, owner);
  assert.ok(primary);
  const id = newInstanceId();
  await insertInstance(
    database.pool,
    { id, agentId: owner, ordinal, machineId: primary.machine_id, machineSlot: primary.machine_slot + (ordinal === 2 ? 5 : 20 + ordinal), state: "ready" },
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

async function runCount(): Promise<number> {
  const result = await database.pool.query("SELECT id FROM runs WHERE agent_id = $1", [agentId]);
  return Number(result.rowCount);
}

/** Puts `instead` in place of the next preparation of an instance's home; `prepare` runs the real one. */
function interceptNextPreparation(instead: (prepare: () => Promise<void>) => Promise<void>): void {
  const original = MountedWorkspace.prototype.prepare;
  MountedWorkspace.prototype.prepare = function intercepted(this: MountedWorkspace, instanceId: InstanceId, browser: boolean) {
    MountedWorkspace.prototype.prepare = original;
    return instead(() => original.call(this, instanceId, browser));
  };
}

/** Holds the next run's preparation, its instance claimed: `reached` resolves once it waits, `open` lets it go on. */
function holdNextPreparation(): { reached: Promise<void>; open: () => void } {
  const reached = deferred<void>();
  const gate = deferred<void>();
  interceptNextPreparation(async (prepare) => {
    reached.resolve();
    await gate.promise;
    await prepare();
  });
  return { reached: reached.promise, open: () => gate.resolve() };
}

async function newRoutine(payload: Record<string, unknown> = {}): Promise<string> {
  const created = await app.inject({
    method: "POST",
    url: `/api/agents/${agentId}/schedules`,
    headers: OWNER,
    payload: { description: "Digest", instruction: "Write the digest.", cron: "0 9 * * 1", ...payload },
  });
  assert.equal(created.statusCode, 201, created.body);
  return String(created.json().id);
}

function trigger(scheduleId: string) {
  return app.inject({
    method: "POST",
    url: `/api/agents/${agentId}/schedules/${scheduleId}/trigger`,
    headers: { "X-Guilds-User": OWNER["X-Guilds-User"], "X-Guilds-Org": OWNER["X-Guilds-Org"] },
  });
}

async function routineRunInstances(scheduleId: string): Promise<string[]> {
  const result = await database.pool.query<{ instance_id: string }>(
    "SELECT instance_id FROM runs WHERE schedule_id = $1 ORDER BY created_at, id",
    [scheduleId],
  );
  return result.rows.map((row) => row.instance_id);
}

async function orgSlots(): Promise<number> {
  const agent = await getAgent(database.pool, agentId);
  assert.ok(agent?.org_id);
  return admission.orgCount(agent.org_id);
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
  for (const malformed of ["../x", "a b", "inst_short"]) {
    const refusedPick = await startRun({ message: "malformed", instance_id: malformed });
    assert.equal(refusedPick.statusCode, 404, `${malformed}: ${refusedPick.body}`);
  }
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
  /** The instance a claim for new work takes, given back at once. */
  const claimed = async (): Promise<string | undefined> => {
    const claim = await generations.claimInstance("r_probe", owner, null, null);
    if (claim !== null) generations.release(claim);
    return claim?.instanceId;
  };

  // Neither has a login: the first available takes the work and fails as a lone instance would.
  assert.equal(await claimed(), owner);
  await markHarnessLogin(database.pool, other, { harness: "codex", account: null }, now);
  assert.equal(await claimed(), other, "the primary's failed check passes it over");
  assert.equal(await getOpenBlockingIssue(database.pool, owner), null);

  const claim = generations.claim([{ agentId: owner, instanceId: other, guildId: "guild_logins", machineId: null }], "r_held");
  assert.ok(claim);
  assert.equal(await claimed(), owner, "with the eligible one claimed, the first available takes it");
  generations.release(claim);
  await markHarnessLogin(database.pool, primaryInstanceId(owner), { harness: "codex", account: null }, now);
  assert.equal(await claimed(), owner, "both eligible: lowest ordinal first");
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

test("two direct runs started at once take two instances: the second claims the next while the first prepares", { timeout: 60_000 }, async () => {
  hold = deferred<void>();
  const preparing = holdNextPreparation();
  const first = startRun({ message: "first" });
  await preparing.reached;
  const [firstRun, secondRun] = await Promise.all([
    first,
    startRun({ message: "second" }).then((response) => {
      preparing.open();
      return response;
    }),
  ]);
  assert.equal(firstRun.statusCode, 202, firstRun.body);
  assert.equal(secondRun.statusCode, 202, secondRun.body);
  assert.equal(await instanceOfRun(String(firstRun.json().id)), agentId);
  assert.equal(await instanceOfRun(String(secondRun.json().id)), second);
});

test("two routines triggered at once take two instances: the second claims the next while the first prepares", { timeout: 60_000 }, async () => {
  hold = deferred<void>();
  const one = await newRoutine();
  const two = await newRoutine();
  const preparing = holdNextPreparation();
  const first = trigger(one);
  await preparing.reached;
  const [firstTrigger, secondTrigger] = await Promise.all([
    first,
    trigger(two).then((response) => {
      preparing.open();
      return response;
    }),
  ]);
  assert.equal(firstTrigger.statusCode, 201, firstTrigger.body);
  assert.equal(secondTrigger.statusCode, 201, secondTrigger.body);
  assert.deepEqual(await routineRunInstances(one), [agentId]);
  assert.deepEqual(await routineRunInstances(two), [second]);
});

test("a preparation that fails gives its claim back: no run, no slot, no reserved routine, and the instance takes the next start", { timeout: 60_000 }, async () => {
  const runs = await runCount();
  interceptNextPreparation(async () => {
    throw new Error("home unavailable");
  });
  const failed = await startRun({ message: "fails" });
  assert.equal(failed.statusCode, 500, failed.body);
  assert.equal(await runCount(), runs, "no run was created");
  assert.equal(loop.isAgentBusy(agentId), false);
  assert.equal(await orgSlots(), 0);
  hold = deferred<void>();
  const next = await startRun({ message: "next" });
  assert.equal(next.statusCode, 202, next.body);
  assert.equal(await instanceOfRun(String(next.json().id)), agentId);
  hold.resolve();
  hold = null;
  await idle();

  const routine = await newRoutine();
  interceptNextPreparation(async () => {
    throw new Error("home unavailable");
  });
  const refused = await trigger(routine);
  assert.equal(refused.statusCode, 500, refused.body);
  assert.equal(loop.generations.isScheduleReserved(routine), false);
  assert.deepEqual(await routineRunInstances(routine), []);
  assert.equal(loop.isAgentBusy(agentId), false);
  assert.equal(await orgSlots(), 0);
  const retried = await trigger(routine);
  assert.equal(retried.statusCode, 201, retried.body);
  assert.deepEqual(await routineRunInstances(routine), [agentId]);
});

test("a pin never falls back: while its instance is claimed, a pick is 409 and a pinned routine stays due, with nothing on the free one", { timeout: 60_000 }, async () => {
  hold = deferred<void>();
  const pinned = await newRoutine({ instance_id: second });
  const row = await getSchedule(database.pool, agentId, pinned);
  assert.ok(row);
  const preparing = holdNextPreparation();
  const onTwo = startRun({ message: "on two", instance_id: second });
  await preparing.reached;
  const runs = await runCount();

  const picked = await startRun({ message: "also two", instance_id: second });
  assert.equal(picked.statusCode, 409, picked.body);
  const triggered = await trigger(pinned);
  assert.equal(triggered.statusCode, 409, triggered.body);
  await assert.rejects(loop.runs.deliverScheduleRun(row), DeliveryBusyError);
  await loop.runs.fireDueSchedules(new Date(new Date(row.next_run_at).getTime() + 60_000));
  assert.equal((await getSchedule(database.pool, agentId, pinned))?.next_run_at, row.next_run_at, "the occurrence stays due");
  assert.equal(loop.generations.isInstanceBusy({ agentId, instanceId: agentId }), false, "nothing went to the free instance");
  assert.equal(await runCount(), runs);

  preparing.open();
  const started = await onTwo;
  assert.equal(started.statusCode, 202, started.body);
  assert.equal(await instanceOfRun(String(started.json().id)), second);
  assert.deepEqual(await routineRunInstances(pinned), []);
});

test("a routine's claim reserves it before its run is prepared: a second trigger is 409 and one run is made", { timeout: 60_000 }, async () => {
  hold = deferred<void>();
  const routine = await newRoutine();
  const preparing = holdNextPreparation();
  const first = trigger(routine);
  await preparing.reached;
  const again = await trigger(routine);
  assert.equal(again.statusCode, 409, again.body);
  assert.equal(again.json().detail, ROUTINE_RUNNING);
  preparing.open();
  const started = await first;
  assert.equal(started.statusCode, 201, started.body);
  assert.deepEqual(await routineRunInstances(routine), [agentId]);
});

/**
 * Makes the next claim see a stale list: it is offered only a new instance of the agent, which
 * is removed (its row deleted, its hold already released) between the listing and the claim.
 */
async function claimNextFromStaleList(): Promise<InstanceId> {
  const vanished = await addSecondInstance(agentId, 3);
  const generations = loop.generations;
  const original = generations.claim.bind(generations);
  generations.claim = (candidates, runId, scheduleId) => {
    generations.claim = original;
    const [listed] = candidates;
    assert.ok(listed);
    const stale = [{ ...listed, instanceId: vanished }];
    return original(stale, runId, scheduleId);
  };
  await database.pool.query("DELETE FROM agent_instances WHERE id = $1", [vanished]);
  return vanished;
}

test("a candidate removed after the listing is a lost seat, not a missing agent: busy everywhere, released, and the retry starts", { timeout: 60_000 }, async () => {
  const runs = await runCount();

  await claimNextFromStaleList();
  const direct = await startRun({ message: "stale" });
  assert.equal(direct.statusCode, 409, direct.body);
  assert.equal(await runCount(), runs, "no run was created");
  assert.equal(loop.isAgentBusy(agentId), false, "the lost seat's claim was released");
  assert.equal(await orgSlots(), 0);

  await claimNextFromStaleList();
  await assert.rejects(
    loop.runs.deliverGroupRun({ agentId, throughSeq: 1, deliveredThrough: 0, recipients: null }),
    DeliveryBusyError,
    "the group delivery waits: its cursor does not move",
  );
  assert.equal(loop.isAgentBusy(agentId), false);

  const routine = await newRoutine();
  const row = await getSchedule(database.pool, agentId, routine);
  assert.ok(row);
  await database.pool.query("UPDATE schedules SET paused = false WHERE id = $1", [routine]);
  await claimNextFromStaleList();
  await loop.runs.fireDueSchedules(new Date(new Date(row.next_run_at).getTime() + 60_000));
  assert.equal((await getSchedule(database.pool, agentId, routine))?.next_run_at, row.next_run_at, "the occurrence stays due");
  assert.equal(loop.generations.isScheduleReserved(routine), false);
  assert.deepEqual(await routineRunInstances(routine), []);
  assert.equal(await orgSlots(), 0);

  hold = deferred<void>();
  const retried = await startRun({ message: "retry" });
  assert.equal(retried.statusCode, 202, retried.body);
  assert.equal(await instanceOfRun(String(retried.json().id)), agentId);
});

test("a claim on an agent that is gone is still 404", { timeout: 60_000 }, async () => {
  const generations = new ActiveGenerations(activeGenerationsDatabase(database.pool), new AdmissionCoordinator(), OPEN_POLICY);
  const claim = generations.claim([{ agentId: "a_missing", instanceId: "a_missing", guildId: "p_none", machineId: null }], "r_missing");
  assert.ok(claim);
  await assert.rejects(generations.revalidate(claim), (error) => error instanceof RunRequestError && error.status === 404);
  assert.equal(claim.state, "released");
});
