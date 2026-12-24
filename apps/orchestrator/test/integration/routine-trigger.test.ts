import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import type { Database } from "../../src/db/client.js";
import { ScheduleOccurrenceTaken } from "../../src/db/errors.js";
import { insertIssue } from "../../src/db/issues.js";
import { getSchedule, type ScheduleRow } from "../../src/db/schedules.js";
import { generationLive } from "../../src/generation/completion.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { sleep } from "../../src/lib/event.js";
import { newId } from "../../src/lib/ids.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { instructionHash } from "../../src/schedules/item.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { planAfterFire } from "../../src/schedules/timing.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { completionReply, deferred } from "../helpers/generation.js";
import { ExportSandboxes } from "../helpers/live.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const OWNER = {
  "X-Guilds-User": "user_operator",
  "X-Guilds-Org": "org_home",
  "content-type": "application/json",
};
const WINDOW = { timezone: "Europe/Paris", start: "08:00", end: "20:00", max_wakes: 20 };

const dbName = uniqueDbName("agent_platform_routine_trigger");
const previousStream = generationLive.streamCompletion;
/** The last message of each model call, in order. */
const lastMessages: string[] = [];
/** While set, every model call waits for it: the agent stays busy. */
let hold: ReturnType<typeof deferred<void>> | null = null;

let database: Database;
let app: FastifyInstance;
let loop: GenerationLoop;
let guildId: string;
let agentId: string;
let otherAgentId: string;

before(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  generationLive.streamCompletion = async function* stream(request) {
    const last = request.messages.at(-1);
    lastMessages.push(typeof last?.content === "string" ? last.content : "");
    if (hold !== null) {
      await hold.promise;
    }
    yield ["done", completionReply("done")];
  };
  database = await connect(await createIsolatedDatabase(dbName));
  await connectModelProvider(database.pool, "org_home", "deepinfra");
  const notes = new NotesStore(tempDir("guilds-routine-trigger-notes-"), templatesRoot());
  const root = tempDir("guilds-routine-trigger-ws-");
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
  const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: OWNER, payload: { name: "trigger-desk" } });
  assert.equal(guild.statusCode, 201, guild.body);
  guildId = String(guild.json().id);
  agentId = await newAgent("trigger-keeper");
  otherAgentId = await newAgent("trigger-neighbor");
});

beforeEach(() => {
  hold = null;
  lastMessages.length = 0;
});

after(async () => {
  generationLive.streamCompletion = previousStream;
  await loop.close();
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

/**
 * The one wake-up message the routine `scheduleId` sent to the model. Other agents' routines may
 * still run in the background, so the first message of the test is not necessarily this routine's.
 */
function wakeOf(scheduleId: string): string {
  const marker = `"id": ${JSON.stringify(scheduleId)}`;
  const wakes = lastMessages.filter((message) => message.startsWith("Schedule wake-up: ") && message.includes(marker));
  assert.equal(wakes.length, 1, `one wake-up for ${scheduleId}, got ${wakes.length}`);
  return wakes[0] ?? "";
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

async function newRoutine(owner: string, timing: Record<string, unknown>, instruction: string): Promise<string> {
  const created = await app.inject({
    method: "POST",
    url: `/api/agents/${owner}/schedules`,
    headers: OWNER,
    payload: { description: "Digest", instruction, ...timing },
  });
  assert.equal(created.statusCode, 201, created.body);
  return String(created.json().id);
}

function trigger(owner: string, scheduleId: string, user = "user_operator") {
  return app.inject({
    method: "POST",
    url: `/api/agents/${owner}/schedules/${scheduleId}/trigger`,
    headers: { "X-Guilds-User": user, "X-Guilds-Org": "org_home" },
  });
}

async function scheduleOf(owner: string, scheduleId: string): Promise<ScheduleRow> {
  const row = await getSchedule(database.pool, owner, scheduleId);
  assert.ok(row);
  return row;
}

/** The routine's runs, oldest first. */
async function scheduleRunIds(scheduleId: string): Promise<string[]> {
  const result = await database.pool.query<{ id: string }>(
    "SELECT id FROM runs WHERE kind = 'schedule' AND schedule_id = $1 ORDER BY created_at, id",
    [scheduleId],
  );
  return result.rows.map((row) => row.id);
}

async function idle(owner: string): Promise<void> {
  for (let attempt = 0; attempt < 400 && loop.isAgentBusy(owner); attempt += 1) {
    await sleep(25);
  }
  assert.equal(loop.isAgentBusy(owner), false);
}

test("triggering a cron routine starts one run on its instruction and keeps its next wake-up", { timeout: 60_000 }, async () => {
  const scheduleId = await newRoutine(agentId, { cron: "0 9 * * 1" }, "Write the cron digest.");
  const planned = await scheduleOf(agentId, scheduleId);

  const first = await trigger(agentId, scheduleId);
  assert.equal(first.statusCode, 201, first.body);
  const runId = String(first.json().run_id);
  await idle(agentId);
  const run = (await app.inject({ method: "GET", url: `/api/runs/${runId}`, headers: OWNER })).json();
  assert.equal(run.agent_id, agentId);
  assert.equal(run.kind, "schedule");
  assert.equal(run.status, "completed");
  assert.deepEqual(await scheduleRunIds(scheduleId), [runId]);
  const wake = wakeOf(scheduleId);
  assert.match(wake, /Write the cron digest\./);
  assert.match(wake, /"previous_run_at": null/);

  const fired = await scheduleOf(agentId, scheduleId);
  assert.ok(fired.last_run_at);
  assert.equal(new Date(fired.next_run_at).toISOString(), new Date(planned.next_run_at).toISOString());

  lastMessages.length = 0;
  const second = await trigger(agentId, scheduleId);
  assert.equal(second.statusCode, 201, second.body);
  await idle(agentId);
  assert.match(wakeOf(scheduleId), new RegExp(`"previous_run_at": "${new Date(fired.last_run_at).toISOString().slice(0, 19)}`));
  assert.equal((await scheduleRunIds(scheduleId)).length, 2);
});

test("triggering a window routine leaves its wake-up and window count as planned", { timeout: 60_000 }, async () => {
  const scheduleId = await newRoutine(agentId, { window: WINDOW }, "Look around the window.");
  await database.pool.query("UPDATE schedules SET window_fires = 3 WHERE id = $1", [scheduleId]);
  const planned = await scheduleOf(agentId, scheduleId);

  const triggered = await trigger(agentId, scheduleId);
  assert.equal(triggered.statusCode, 201, triggered.body);
  await idle(agentId);
  const after = await scheduleOf(agentId, scheduleId);
  assert.equal(new Date(after.next_run_at).toISOString(), new Date(planned.next_run_at).toISOString());
  assert.equal(after.window_fires, 3);
  assert.ok(after.last_run_at);
  assert.match(wakeOf(scheduleId), /Look around the window\./);
});

test("another agent's, a missing, or an unseen routine is not found", { timeout: 60_000 }, async () => {
  const neighbor = await newRoutine(otherAgentId, { cron: "0 9 * * 1" }, "Neighbor work.");
  const crossed = await trigger(agentId, neighbor);
  assert.equal(crossed.statusCode, 404, crossed.body);
  const missing = await trigger(agentId, "sch_missing");
  assert.equal(missing.statusCode, 404, missing.body);
  const stranger = await trigger(otherAgentId, neighbor, "user_stranger");
  assert.ok([401, 403, 404].includes(stranger.statusCode), stranger.body);
  assert.deepEqual(await scheduleRunIds(neighbor), []);
  assert.equal((await scheduleOf(otherAgentId, neighbor)).last_run_at, null);
});

test("a paused routine or one due for automatic delivery is refused without a run or a change", { timeout: 60_000 }, async () => {
  const scheduleId = await newRoutine(agentId, { cron: "0 9 * * 1" }, "Refused work.");
  const refusedWith = async (pattern: RegExp) => {
    const before = await scheduleOf(agentId, scheduleId);
    const refused = await trigger(agentId, scheduleId);
    assert.equal(refused.statusCode, 409, refused.body);
    assert.match(String(refused.json().detail), pattern);
    assert.deepEqual(await scheduleRunIds(scheduleId), []);
    assert.deepEqual(await scheduleOf(agentId, scheduleId), before);
  };

  await database.pool.query("UPDATE schedules SET paused = true WHERE id = $1", [scheduleId]);
  await refusedWith(/paused/);
  await database.pool.query("UPDATE schedules SET paused = false WHERE id = $1", [scheduleId]);

  await database.pool.query("UPDATE schedules SET next_run_at = $2 WHERE id = $1", [scheduleId, "2020-01-01T00:00:00.000Z"]);
  await refusedWith(/already due/);
  await loop.runs.fireDueSchedules(new Date());
  await idle(agentId);
  assert.equal((await scheduleRunIds(scheduleId)).length, 1, "the scheduler fires the due routine once");
  assert.ok(new Date((await scheduleOf(agentId, scheduleId)).next_run_at).getTime() > Date.now());
});

test("a guild hold skips automatic wakes and permits manual runs even after the planned time", { timeout: 60_000 }, async () => {
  const id = await newRoutine(agentId, { window: WINDOW }, "Manual work.");
  const planned = await scheduleOf(agentId, id);
  await database.pool.query("UPDATE guilds SET routines_enabled = false WHERE id = $1", [guildId]);
  try {
    const first = await trigger(agentId, id);
    assert.equal(first.statusCode, 201, first.body);
    await idle(agentId);
    assert.equal((await scheduleOf(agentId, id)).next_run_at, planned.next_run_at);

    await database.pool.query("UPDATE schedules SET next_run_at = $2, window_fires = 3 WHERE id = $1", [id, "2020-01-01T00:00:00Z"]);
    const due = await scheduleOf(agentId, id);
    await loop.runs.fireDueSchedules(new Date());
    assert.deepEqual(await scheduleRunIds(id), [first.json().run_id]);
    const second = await trigger(agentId, id);
    assert.equal(second.statusCode, 201, second.body);
    await idle(agentId);
    const after = await scheduleOf(agentId, id);
    assert.ok(after.last_run_at);
    assert.equal(after.next_run_at, due.next_run_at);
    assert.equal(after.window_fires, 3);
    await loop.runs.fireDueSchedules(new Date());
    assert.deepEqual(await scheduleRunIds(id), [first.json().run_id, second.json().run_id]);

    await database.pool.query("UPDATE schedules SET paused = true WHERE id = $1", [id]);
    const paused = await trigger(agentId, id);
    assert.equal(paused.statusCode, 409);
    assert.match(String(paused.json().detail), /paused/);
  } finally {
    await database.pool.query("UPDATE guilds SET routines_enabled = true WHERE id = $1", [guildId]);
  }
});

test("a busy or disabled agent is refused, and simultaneous presses start one run", { timeout: 60_000 }, async () => {
  const scheduleId = await newRoutine(agentId, { cron: "0 9 * * 1" }, "Busy work.");
  hold = deferred<void>();
  const presses = await Promise.all([trigger(agentId, scheduleId), trigger(agentId, scheduleId), trigger(agentId, scheduleId)]);
  assert.deepEqual(presses.map((press) => press.statusCode).sort(), [201, 409, 409]);
  const busy = presses.find((press) => press.statusCode === 409);
  // The run that won reserves its routine: the other presses are refused as that routine running.
  assert.match(String(busy?.json().detail), /the routine is already running/);
  const afterStart = await scheduleOf(agentId, scheduleId);

  const whileBusy = await trigger(agentId, scheduleId);
  assert.equal(whileBusy.statusCode, 409, whileBusy.body);
  assert.match(String(whileBusy.json().detail), /the routine is already running/);
  // Another routine of the agent finds its one instance generating.
  const otherId = await newRoutine(agentId, { cron: "0 10 * * 1" }, "Other work.");
  const other = await trigger(agentId, otherId);
  assert.equal(other.statusCode, 409, other.body);
  assert.match(String(other.json().detail), /already generating/);
  await loop.runs.fireDueSchedules(new Date(Date.now() + 8 * 24 * 60 * 60_000));
  hold.resolve();
  hold = null;
  await idle(agentId);
  assert.equal((await scheduleRunIds(scheduleId)).length, 1, "neither a refusal nor the busy tick queued a run");
  assert.deepEqual((await scheduleOf(agentId, scheduleId)).last_run_at, afterStart.last_run_at);

  const report = { guildId, orgId: "org_home", agentName: "trigger-keeper", runId: null, kind: "api" as const, detail: "401", toolName: null };
  await insertIssue(database.pool, { ...report, issueId: "iss_trigger", agentId, severity: "blocking", summary: "Login revoked" }, new Date());
  const disabled = await trigger(agentId, scheduleId);
  assert.equal(disabled.statusCode, 409, disabled.body);
  assert.match(String(disabled.json().detail), /disabled by a blocking issue/);
  assert.equal((await scheduleRunIds(scheduleId)).length, 1);
  await database.pool.query("DELETE FROM guild_issues WHERE id = 'iss_trigger'");
});

test("a run that cannot be created leaves the routine unchanged and the agent free", { timeout: 60_000 }, async () => {
  const scheduleId = await newRoutine(agentId, { cron: "0 9 * * 1" }, "Failing work.");
  const before = await scheduleOf(agentId, scheduleId);
  const runsDb = (loop.runs as unknown as { db: { createScheduleRun: () => Promise<void> } }).db;
  const create = runsDb.createScheduleRun;
  runsDb.createScheduleRun = async () => {
    throw new Error("insert failed");
  };
  try {
    const failed = await trigger(agentId, scheduleId);
    assert.equal(failed.statusCode, 500, failed.body);
  } finally {
    runsDb.createScheduleRun = create;
  }
  assert.deepEqual(await scheduleOf(agentId, scheduleId), before);
  assert.deepEqual(await scheduleRunIds(scheduleId), []);
  assert.equal(loop.isAgentBusy(agentId), false);
});

test("a wake reads live embeds as its agent and keeps references and the saved instruction intact", async () => {
  const write = async (name: string, id: string, content: string) => {
    const response = await app.inject({
      method: "PUT",
      url: `/api/org/notes/${name}.md`,
      headers: OWNER,
      payload: { content, access: { type: "agent", id, mode: "read" } },
    });
    assert.ok(response.statusCode < 300, response.body);
    return String(response.json().display_path);
  };
  const path = await write("brief", agentId, "Original brief");
  const hidden = await write("restricted", otherAgentId, "Private draft");
  const instruction = `![[${path}]] [[${path}]] ![[${hidden}]]`;
  const id = await newRoutine(agentId, { cron: "0 9 * * 1" }, instruction);
  await write("brief", agentId, "Updated brief");
  const started = await trigger(agentId, id);
  assert.equal(started.statusCode, 201, started.body);
  await idle(agentId);
  const message = wakeOf(id);
  assert.match(message, /Updated brief/);
  assert.ok(message.includes(`[[${path}]]`));
  assert.match(message, /not reachable/);
  assert.doesNotMatch(message, /Private draft|Original brief/);
  assert.equal((await scheduleOf(agentId, id)).instruction, instruction);
  const run = await app.inject({ method: "GET", url: `/api/runs/${started.json().run_id}`, headers: OWNER });
  assert.equal(run.json().instruction_hash, instructionHash(instruction));
});

/** The routine's occurrence runs, as the scheduler created them, with the due time each was for. */
async function occurrences(scheduleId: string): Promise<string[]> {
  const result = await database.pool.query<{ scheduled_for: string }>(
    "SELECT scheduled_for FROM runs WHERE schedule_id = $1 AND scheduled_for IS NOT NULL ORDER BY scheduled_for",
    [scheduleId],
  );
  return result.rows.map((row) => new Date(row.scheduled_for).toISOString());
}

/** A minute after the routine's next wake-up: the time a tick finds it due. */
async function dueTick(owner: string, scheduleId: string): Promise<Date> {
  return new Date(new Date((await scheduleOf(owner, scheduleId)).next_run_at).getTime() + 60_000);
}

test("a manual run against a tick, and an occurrence that outlasts the next, each give one run per occurrence", { timeout: 60_000 }, async () => {
  const owner = await newAgent("occurrence-keeper");
  const scheduleId = await newRoutine(owner, { cron: "0 9 * * 1" }, "Weekly digest.");
  const planned = await scheduleOf(owner, scheduleId);

  // A manual run holds the routine: the tick that finds it due leaves it due.
  hold = deferred<void>();
  const manual = await trigger(owner, scheduleId);
  assert.equal(manual.statusCode, 201, manual.body);
  assert.equal(loop.generations.isScheduleReserved(scheduleId), true);
  const first = await dueTick(owner, scheduleId);
  await loop.runs.fireDueSchedules(first);
  assert.equal((await scheduleRunIds(scheduleId)).length, 1);
  assert.equal(new Date((await scheduleOf(owner, scheduleId)).next_run_at).getTime(), new Date(planned.next_run_at).getTime());
  hold.resolve();
  hold = null;
  await idle(owner);
  assert.equal(loop.generations.isScheduleReserved(scheduleId), false);

  // Free again, the next tick runs that occurrence once, and a repeat of the tick runs nothing.
  await loop.runs.fireDueSchedules(first);
  await idle(owner);
  await loop.runs.fireDueSchedules(first);
  await idle(owner);
  assert.deepEqual(await occurrences(scheduleId), [new Date(planned.next_run_at).toISOString()]);
  assert.equal((await scheduleRunIds(scheduleId)).length, 2);

  // An occurrence still running when the next one comes keeps that one due until it ends.
  hold = deferred<void>();
  const second = await dueTick(owner, scheduleId);
  await loop.runs.fireDueSchedules(second);
  const third = await dueTick(owner, scheduleId);
  const pending = (await scheduleOf(owner, scheduleId)).next_run_at;
  await loop.runs.fireDueSchedules(third);
  assert.equal((await occurrences(scheduleId)).length, 2);
  assert.equal(new Date((await scheduleOf(owner, scheduleId)).next_run_at).getTime(), new Date(pending).getTime());
  hold.resolve();
  hold = null;
  await idle(owner);
  await loop.runs.fireDueSchedules(third);
  await idle(owner);
  assert.equal((await occurrences(scheduleId)).length, 3);
  assert.equal((await scheduleRunIds(scheduleId)).length, 4);
});

test("an occurrence's run and the schedule's advance commit together, so a second process or a restart makes no second run", { timeout: 60_000 }, async () => {
  const owner = await newAgent("occurrence-twin");
  const scheduleId = await newRoutine(owner, { cron: "0 9 * * 1" }, "Twin digest.");
  const stale = await scheduleOf(owner, scheduleId);
  const firedAt = await dueTick(owner, scheduleId);
  const occurrence = { scheduledFor: new Date(stale.next_run_at), firedAt, next: planAfterFire(stale, firedAt) };

  // An advance that fails takes the run's insert back with it.
  await assert.rejects(loop.runs.deliverScheduleRun(stale, newId("r"), { ...occurrence, next: { at: new Date(Number.NaN), windowFires: 0 } }));
  await idle(owner);
  assert.deepEqual(await scheduleRunIds(scheduleId), []);
  assert.equal(new Date((await scheduleOf(owner, scheduleId)).next_run_at).getTime(), occurrence.scheduledFor.getTime());

  await loop.runs.deliverScheduleRun(stale, newId("r"), occurrence);
  await idle(owner);
  assert.equal(new Date((await scheduleOf(owner, scheduleId)).next_run_at).getTime(), occurrence.next.at.getTime());
  // Another process, or this one after a restart, still holding the stale row, fires the same occurrence.
  await assert.rejects(loop.runs.deliverScheduleRun(stale, newId("r"), occurrence), ScheduleOccurrenceTaken);
  await idle(owner);
  assert.equal((await scheduleRunIds(scheduleId)).length, 1);
  assert.deepEqual(await occurrences(scheduleId), [occurrence.scheduledFor.toISOString()]);
});

test("a routine's run an operator resumes does not reserve its routine", { timeout: 60_000 }, async () => {
  const owner = await newAgent("occurrence-resumer");
  const scheduleId = await newRoutine(owner, { cron: "0 9 * * 1" }, "Resumable digest.");
  const started = await trigger(owner, scheduleId);
  assert.equal(started.statusCode, 201, started.body);
  await idle(owner);
  const [runId] = await scheduleRunIds(scheduleId);
  const reopened = await app.inject({ method: "POST", url: `/api/runs/${runId}/resume`, headers: { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" } });
  assert.equal(reopened.statusCode, 200, reopened.body);
  hold = deferred<void>();
  const resumed = await app.inject({ method: "POST", url: `/api/runs/${runId}/messages`, headers: OWNER, payload: { content: "One more thing." } });
  assert.equal(resumed.statusCode, 202, resumed.body);
  assert.equal(loop.isAgentBusy(owner), true);
  assert.equal(loop.generations.isScheduleReserved(scheduleId), false);
  hold.resolve();
  hold = null;
  await idle(owner);
});
