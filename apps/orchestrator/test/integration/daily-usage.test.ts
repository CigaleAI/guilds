import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { deleteAgent } from "../../src/db/agents.js";
import type { Database } from "../../src/db/client.js";
import { deleteGuild, insertGuild, updateGuild } from "../../src/db/guilds.js";
import { addInstance, detachInstance, setInstanceState } from "../../src/db/instances.js";
import { insertMember, insertOrg } from "../../src/db/orgs.js";
import {
  appendRunError,
  completeGroupDelivery,
  completeRun,
  createRun,
  getRun,
  insertMessage,
  nextSeq,
  reopenRun,
} from "../../src/db/runs.js";
import type { MessageMetadata } from "../../src/db/schema/index.js";
import { getOrgMonthlyUsage, getUsage, incrementOrgUsage, NO_DAILY_USAGE, utcDay, utcMonth } from "../../src/db/usage.js";
import { insertUser } from "../../src/db/users.js";
import { dropVideoJob, insertVideoJob, settleVideoJob } from "../../src/db/videos.js";
import { RunLimitError } from "../../src/generation/errors.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import type { UsageTrend, UsageTrendDay } from "../../src/usage/daily.js";
import { usageTrendForOrg } from "../../src/usage/view.js";
import { addTestAgent } from "../helpers/agents.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { agentConfig, runSnapshot } from "../helpers/generation.js";
import { ExportSandboxes } from "../helpers/live.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const OWNER = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const TEAMMATE = { "X-Guilds-User": "user_daily_teammate", "X-Guilds-Org": "org_home" };
const NOON = new Date("2026-12-20T12:00:00.000Z");

const dbName = uniqueDbName("agent_platform_daily_usage");
let database: Database;
let app: FastifyInstance;
let loop: GenerationLoop;
let created = 0;

before(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  database = await connect(await createIsolatedDatabase(dbName));
  const db = database.pool;
  const notes = new NotesStore(tempDir("guilds-daily-usage-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  app = await buildApp(database, { db, notes, scripts: agentScripts(db), schedules: agentSchedules(db) });
  const workspaceRoot = tempDir("guilds-daily-usage-ws-");
  loop = generationLoop(db, {
    mcp: mcpPool(db),
    notes,
    workspaceRoot,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: new ExportSandboxes(workspaceRoot),
  });
  await insertUser(db, { userId: "user_daily_teammate", name: "daily-teammate" }, NOON);
  await insertMember(db, { org_id: "org_home", user_id: "user_daily_teammate", role: "member" }, NOON);
});

after(async () => {
  await loop.close();
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

/** A guild with one agent and an active direct run of it. */
type SeededGuild = { guildId: string; agentId: string; runId: string };

async function seedGuild(
  visibility: "org" | "private" = "org",
  { orgId, userId } = { orgId: "org_home", userId: "user_operator" },
): Promise<SeededGuild> {
  created += 1;
  const seeded = { guildId: `guild_daily_${created}`, agentId: `a_daily_${created}`, runId: `r_daily_${created}` };
  await insertGuild(
    database.pool,
    { guildId: seeded.guildId, name: `daily-${created}`, orgId, visibility, creatorUserId: userId },
    NOON,
  );
  await addTestAgent(
    database.pool,
    orgId,
    { agentId: seeded.agentId, guildId: seeded.guildId, name: `daily-agent-${created}`, config: agentConfig({ browser: false }) },
    NOON,
  );
  await seedRun(seeded.agentId, seeded.runId);
  return seeded;
}

async function seedRun(agentId: string, runId: string, instanceId = primaryInstanceId(agentId)): Promise<void> {
  await createRun(
    database.pool,
    {
      runId,
      agentId,
      instanceId,
      configSnapshot: runSnapshot(),
      systemContent: "sys",
      promptContent: "prompt",
      userContent: "go",
      systemPromptHash: "s",
      agentPromptHash: "t",
      memoryPromptHash: "m",
    },
    NOON,
  );
}

async function reply(runId: string, metadata: MessageMetadata, now: Date = NOON): Promise<void> {
  const seq = await nextSeq(database.pool, runId);
  await insertMessage(database.pool, { runId, seq, payload: { role: "assistant", content: "done" }, metadata }, now);
}

function priced(input: number, output: number, cost: number): MessageMetadata {
  return {
    generation: 1,
    usage: { input_tokens: input, output_tokens: output, cache_read_tokens: 0 },
    cost_usd: cost,
    cost_source: "provider",
  };
}

async function recordFailure(runId: string, operation: string, generation: number): Promise<void> {
  const entry = { at: NOON.toISOString(), generation, operation, error_type: "Error", message: "stopped" };
  await appendRunError(database.pool, runId, entry, NOON);
}

/** Ends the run's first generation on `cap` with a wake-up pending, which is cancelled for the cap. */
async function endOnCapWithPendingWake(run: SeededGuild, cap: string): Promise<void> {
  const { runId, agentId } = run;
  await loop.wakes.set({ runId, agentId, maxWakeUps: 10 }, { minutes: 30, message: null, toolCallId: "call_set" }, NOON);
  const turn = { runId, generation: 1, log: { run_id: runId, agent_id: agentId } };
  await loop.events.recordError(turn, cap, new RunLimitError(cap, "limit"));
  await loop.runWakes.cancelForCap(turn, cap);
}

/** The guild's daily rows, oldest first, their costs as numbers. */
async function dailyRows(guildId: string) {
  const result = await database.pool.query<Record<string, unknown>>(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, input_tokens, output_tokens, cost_usd::float8 AS cost_usd, failed_runs,
            subscription_reports, unpriced_reports, partial_reports, missing_token_reports
     FROM guild_daily_usage WHERE guild_id = $1 ORDER BY guild_daily_usage.day`,
    [guildId],
  );
  return result.rows;
}

async function failedRuns(guildId: string): Promise<number> {
  return (await dailyRows(guildId)).reduce((total, row) => total + Number(row.failed_runs), 0);
}

/** Today's figures of the trend the route returns to a user. */
async function todayFor(headers: Record<string, string>): Promise<UsageTrendDay> {
  const response = await app.inject({ method: "GET", url: "/api/usage/daily", headers });
  assert.equal(response.statusCode, 200, response.body);
  const trend: UsageTrend = response.json();
  assert.equal(trend.days.length, 30);
  const today = trend.days.at(-1);
  assert.ok(today);
  assert.equal(today.in_progress, true);
  return today;
}

/** The organisation's lifetime totals the route returns to its owner. */
async function organisationTotals() {
  const response = await app.inject({ method: "GET", url: "/api/usage", headers: OWNER });
  assert.equal(response.statusCode, 200, response.body);
  const { input_tokens, output_tokens, cost_usd, calls } = response.json().organisation;
  return { input_tokens, output_tokens, cost_usd, calls };
}

/** What a day counts more than it did in `earlier`. */
function dayGrowth(earlier: UsageTrendDay, later: UsageTrendDay) {
  const grown = (key: keyof typeof NO_DAILY_USAGE) => Number((Number(later[key]) - Number(earlier[key])).toFixed(8));
  return {
    input_tokens: grown("input_tokens"),
    output_tokens: grown("output_tokens"),
    cost_usd: grown("cost_usd"),
    failed_runs: grown("failed_runs"),
    subscription_reports: grown("subscription_reports"),
    unpriced_reports: grown("unpriced_reports"),
    partial_reports: grown("partial_reports"),
    missing_token_reports: grown("missing_token_reports"),
  };
}

describe("daily usage", { concurrency: 1 }, () => {
  test("a message counts in its guild's day beside the counters, whose totals stay as they were", async () => {
    const { guildId, agentId, runId } = await seedGuild();
    const orgBefore = await getUsage(database.pool, "org", "org_home");
    const monthBefore = await getOrgMonthlyUsage(database.pool, "org_home", utcMonth(NOON));
    const usage = { input_tokens: 100, output_tokens: 40, cache_read_tokens: 20 };
    await reply(runId, { usage, cost_usd: 0.25, cost_source: "provider" });

    assert.deepEqual(await dailyRows(guildId), [
      { ...NO_DAILY_USAGE, day: "2026-12-20", input_tokens: 100, output_tokens: 40, cost_usd: 0.25 },
    ]);
    for (const [scope, id] of [["agent", agentId], ["guild", guildId]] as const) {
      const counter = await getUsage(database.pool, scope, id);
      assert.deepEqual(
        [counter?.input_tokens, counter?.output_tokens, counter?.cache_read_tokens, Number(counter?.cost_usd), counter?.calls],
        [100, 40, 20, 0.25, 1],
      );
    }
    const orgAfter = await getUsage(database.pool, "org", "org_home");
    const monthAfter = await getOrgMonthlyUsage(database.pool, "org_home", utcMonth(NOON));
    assert.equal(Number(orgAfter?.input_tokens) - Number(orgBefore?.input_tokens ?? 0), 100);
    assert.equal(Number(monthAfter?.calls) - Number(monthBefore?.calls ?? 0), 1);
  });

  test("a turn that reported no tokens counts in the day alone", async () => {
    const { guildId, runId } = await seedGuild();
    await reply(runId, { from_harness: "codex", usage_extent: "none" });
    assert.deepEqual(await dailyRows(guildId), [
      { ...NO_DAILY_USAGE, day: "2026-12-20", subscription_reports: 1, missing_token_reports: 1 },
    ]);
    assert.equal(await getUsage(database.pool, "guild", guildId), null);
  });

  test("a turn that reported no tokens is one subscription turn of the trend, alone or beside a priced call, and in no total", async () => {
    const { guildId, runId } = await seedGuild();
    const now = new Date();
    const missing = { ...NO_DAILY_USAGE, subscription_reports: 1, missing_token_reports: 1 };
    const dayBefore = await todayFor(OWNER);
    const totalsBefore = await organisationTotals();
    await reply(runId, { from_harness: "codex", usage_extent: "none" }, now);
    assert.deepEqual(dayGrowth(dayBefore, await todayFor(OWNER)), missing);
    assert.deepEqual(await organisationTotals(), totalsBefore);

    await reply(runId, priced(100, 40, 0.25), now);
    assert.deepEqual(dayGrowth(dayBefore, await todayFor(OWNER)), { ...missing, input_tokens: 100, output_tokens: 40, cost_usd: 0.25 });
    const counter = await getUsage(database.pool, "guild", guildId);
    assert.deepEqual(
      [counter?.input_tokens, counter?.output_tokens, Number(counter?.cost_usd), counter?.calls],
      [100, 40, 0.25, 1],
    );
  });

  test("messages on either side of UTC midnight count on their own dates", async () => {
    const { guildId, runId } = await seedGuild();
    await reply(runId, priced(1, 0, 0), new Date("2026-12-20T23:59:59.999Z"));
    await reply(runId, priced(2, 0, 0), new Date("2026-12-21T00:00:00.000Z"));
    assert.deepEqual(
      (await dailyRows(guildId)).map((row) => [row.day, row.input_tokens]),
      [["2026-12-20", 1], ["2026-12-21", 2]],
    );
  });

  test("messages of several runs written at once are all counted", async () => {
    const { guildId, agentId } = await seedGuild();
    const runIds = Array.from({ length: 12 }, (_, index) => `${guildId}_run_${index}`);
    for (const runId of runIds) {
      await seedRun(agentId, runId);
    }
    await Promise.all(runIds.map((runId) => reply(runId, priced(10, 3, 0.01))));
    assert.deepEqual(await dailyRows(guildId), [
      { ...NO_DAILY_USAGE, day: "2026-12-20", input_tokens: 120, output_tokens: 36, cost_usd: 0.12 },
    ]);
  });

  test("a coach's usage writes no daily row", async () => {
    const count = async () => (await database.pool.query("SELECT 1 FROM guild_daily_usage")).rowCount;
    const rowsBefore = await count();
    await incrementOrgUsage(database.pool, "org_home", priced(5, 5, 1), new Date("2026-12-01T12:00:00.000Z"));
    assert.equal(await count(), rowsBefore);
  });

  test("a video whose run takes no more turns counts on the date its job is closed", async () => {
    const { guildId, agentId, runId } = await seedGuild();
    const jobId = `vid_${guildId}`;
    const model = "openrouter/google/veo-3.1";
    await insertVideoJob(
      database.pool,
      { jobId, runId, agentId, model, pollingUrl: "https://example.com/v", prompt: "a fox", homePath: "fox.mp4", setToolCallId: "c1" },
      NOON,
    );
    const usage = { model, input_tokens: 0, output_tokens: 0, cost_usd: 3.2, cost_source: "provider" as const };
    await settleVideoJob(database.pool, jobId, { bytes: 1, usage, error: null }, NOON);
    await dropVideoJob(database.pool, jobId, new Date("2026-12-21T08:00:00.000Z"));
    assert.deepEqual(await dailyRows(guildId), [{ ...NO_DAILY_USAGE, day: "2026-12-21", cost_usd: 3.2 }]);
  });

  test("deleting an agent keeps its guild's days, and deleting the guild removes them", async () => {
    const { guildId, agentId, runId } = await seedGuild();
    await reply(runId, priced(7, 1, 0.5));
    const kept = await dailyRows(guildId);
    await deleteAgent(database.pool, agentId);
    assert.deepEqual(await dailyRows(guildId), kept);
    await deleteGuild(database.pool, guildId);
    assert.deepEqual(await dailyRows(guildId), []);
  });

  test("a failed run counts once, on the date it first completed, however often it completes", async () => {
    const { guildId, runId } = await seedGuild();
    await recordFailure(runId, "llm.complete", 1);
    assert.equal(await failedRuns(guildId), 0, "a run that is still active has not failed");
    await Promise.all([completeRun(database.pool, runId, NOON), completeRun(database.pool, runId, NOON)]);
    await completeRun(database.pool, runId, new Date("2026-12-21T12:00:00.000Z"));
    await reopenRun(database.pool, runId, NOON);
    await reply(runId, { generation: 2 });
    await recordFailure(runId, "llm.complete", 2);
    await completeRun(database.pool, runId, new Date("2026-12-22T12:00:00.000Z"));
    assert.deepEqual(await dailyRows(guildId), [{ ...NO_DAILY_USAGE, day: "2026-12-20", failed_runs: 1 }]);
    assert.equal((await getRun(database.pool, runId))?.status, "completed");
  });

  test("a failed group delivery counts once", async () => {
    const { guildId, agentId, runId } = await seedGuild();
    await recordFailure(runId, "sandbox.ensure", 1);
    const delivery = { id: runId, agent_id: agentId, group_chat_through_seq: 3 };
    await completeGroupDelivery(database.pool, delivery, NOON);
    await completeGroupDelivery(database.pool, delivery, NOON);
    assert.equal(await failedRuns(guildId), 1);
  });

  test("removing an instance counts each of its active runs that ended in failure, once", async () => {
    const { guildId, agentId, runId: primaryRunId } = await seedGuild();
    const added = await addInstance(database.pool, { agentId, ordinal: 2, caps: { maxInstancesPerAgent: 2, maxPerMachine: null } });
    assert.ok("instance" in added);
    const instanceId = added.instance.id;
    await setInstanceState(database.pool, instanceId, "ready");
    const failed = `${guildId}_failed`;
    const clean = `${guildId}_clean`;
    const cancelled = `${guildId}_cancelled`;
    const counted = `${guildId}_counted`;
    for (const runId of [failed, clean, cancelled, counted]) {
      await seedRun(agentId, runId, instanceId);
    }
    for (const runId of [failed, counted, primaryRunId]) {
      await recordFailure(runId, "llm.complete", 1);
    }
    await recordFailure(cancelled, "generation.cancelled", 1);
    await completeRun(database.pool, counted, NOON);
    await reopenRun(database.pool, counted, NOON);

    const removedAt = new Date("2026-12-21T12:00:00.000Z");
    assert.equal(await detachInstance(database.pool, agentId, instanceId, removedAt), null);
    assert.equal(await detachInstance(database.pool, agentId, instanceId, removedAt), null);
    assert.deepEqual(await dailyRows(guildId), [
      { ...NO_DAILY_USAGE, day: "2026-12-20", failed_runs: 1 },
      { ...NO_DAILY_USAGE, day: "2026-12-21", failed_runs: 1 },
    ]);
    assert.equal((await getRun(database.pool, failed))?.status, "completed");
  });

  test("a run that ended on a cap counts one failure when its pending wake-up is cancelled for the cap", async () => {
    for (const cap of ["generation.max_tool_calls", "generation.max_input_tokens"]) {
      const seeded = await seedGuild();
      await endOnCapWithPendingWake(seeded, cap);
      assert.deepEqual(
        (await getRun(database.pool, seeded.runId))?.errors.map((entry) => entry.operation),
        [cap, "wake.cancelled"],
      );
      await completeRun(database.pool, seeded.runId, NOON);
      await completeRun(database.pool, seeded.runId, NOON);
      assert.deepEqual(await dailyRows(seeded.guildId), [{ ...NO_DAILY_USAGE, day: "2026-12-20", failed_runs: 1 }], cap);
    }
  });

  test("a recovered, a cancelled, and a clean run count no failure", async () => {
    const recovered = await seedGuild();
    await recordFailure(recovered.runId, "llm.complete", 1);
    await reply(recovered.runId, { generation: 2 });
    const cancelled = await seedGuild();
    await recordFailure(cancelled.runId, "generation.cancelled", 1);
    const clean = await seedGuild();
    for (const { guildId, runId } of [recovered, cancelled, clean]) {
      await completeRun(database.pool, runId, NOON);
      assert.equal(await failedRuns(guildId), 0);
    }
  });

  test("a member's trend holds nothing of a guild they cannot see, and follows its visibility", async () => {
    const shared = await seedGuild();
    const hidden = await seedGuild("private");
    const now = new Date();
    const memberBefore = await todayFor(TEAMMATE);
    const ownerBefore = await todayFor(OWNER);

    await reply(shared.runId, priced(10, 2, 0.5), now);
    await reply(hidden.runId, priced(1000, 200, 7), now);
    await reply(
      hidden.runId,
      { usage: { input_tokens: 50, output_tokens: 0, cache_read_tokens: 0 }, cost_usd: 0, cost_source: "subscription", usage_extent: "partial" },
      now,
    );
    await reply(
      hidden.runId,
      { usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 }, cost_usd: 0, cost_source: "unavailable" },
      now,
    );
    await reply(hidden.runId, { usage_extent: "none" }, now);
    await recordFailure(hidden.runId, "llm.complete", 1);
    await completeRun(database.pool, hidden.runId, now);

    const sharedUsage = { ...NO_DAILY_USAGE, input_tokens: 10, output_tokens: 2, cost_usd: 0.5 };
    const allUsage = {
      input_tokens: 1061,
      output_tokens: 203,
      cost_usd: 7.5,
      failed_runs: 1,
      subscription_reports: 2,
      unpriced_reports: 1,
      partial_reports: 1,
      missing_token_reports: 1,
    };
    assert.deepEqual(dayGrowth(memberBefore, await todayFor(TEAMMATE)), sharedUsage);
    assert.deepEqual(dayGrowth(ownerBefore, await todayFor(OWNER)), allUsage);

    await updateGuild(database.pool, hidden.guildId, now, { visibility: "org" });
    assert.deepEqual(dayGrowth(memberBefore, await todayFor(TEAMMATE)), allUsage);
    await updateGuild(database.pool, hidden.guildId, now, { visibility: "private" });
    assert.deepEqual(dayGrowth(memberBefore, await todayFor(TEAMMATE)), sharedUsage);
  });

  test("a user who sees no guild gets zeros, not the organisation's total", async () => {
    await insertUser(database.pool, { userId: "user_daily_alone", name: "daily-alone" }, NOON);
    const today = await todayFor({ "X-Guilds-User": "user_daily_alone" });
    assert.deepEqual(today, { ...NO_DAILY_USAGE, date: utcDay(new Date()), in_progress: true, coverage: "partial" });
  });

  test("a trend leaves out the dates before counting began and those older than its window", async () => {
    const owner = { orgId: "org_daily_trend", userId: "user_daily_trend" };
    await insertUser(database.pool, { userId: owner.userId, name: "daily-trend-owner" }, NOON);
    await insertOrg(database.pool, { ...owner, name: "daily-trend", slug: "daily-trend" }, NOON);
    const { runId } = await seedGuild("org", owner);
    await reply(runId, priced(1, 1, 1), new Date("2027-02-01T12:00:00.000Z"));
    await reply(runId, priced(3, 1, 1), new Date("2027-02-02T12:00:00.000Z"));
    await reply(runId, priced(5, 1, 1), new Date("2027-03-03T12:00:00.000Z"));
    const readTrend = () =>
      usageTrendForOrg({ db: database.pool }, { id: owner.orgId }, owner.userId, new Date("2027-03-03T13:00:00.000Z"));

    await database.pool.query("UPDATE daily_usage_collection SET started_at = '2027-01-01T00:00:00Z'");
    const whole = await readTrend();
    assert.equal(whole.days[0]?.date, "2027-02-02");
    assert.equal(whole.days[0]?.input_tokens, 3);
    assert.equal(whole.days.at(-1)?.input_tokens, 5);

    await database.pool.query("UPDATE daily_usage_collection SET started_at = '2027-02-03T10:00:00Z'");
    const late = await readTrend();
    assert.equal(late.collection_started_at, "2027-02-03T10:00:00+00:00");
    assert.deepEqual(late.days.slice(0, 3).map((day) => [day.coverage, day.input_tokens]), [
      ["unavailable", null],
      ["partial", 0],
      ["complete", 0],
    ]);
  });
});
