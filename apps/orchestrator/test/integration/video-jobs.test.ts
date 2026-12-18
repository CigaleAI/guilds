import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { getAgent } from "../../src/db/agents.js";
import type { Database } from "../../src/db/client.js";
import { getRun, listMessages } from "../../src/db/runs.js";
import type { RunError } from "../../src/db/schema/index.js";
import { getUsage } from "../../src/db/usage.js";
import { countRunVideoJobs, insertVideoJob, settleVideoJob } from "../../src/db/videos.js";
import { generationLive } from "../../src/generation/completion.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { RunVideos, runVideosDatabase } from "../../src/generation/videos.js";
import { newId } from "../../src/lib/ids.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { completionReply } from "../helpers/generation.js";
import { ExportSandboxes } from "../helpers/live.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const OWNER = {
  "X-Guilds-User": "user_operator",
  "X-Guilds-Org": "org_home",
  "content-type": "application/json",
};
const MODEL = "openrouter/google/veo-3.1";
const BASE = "https://openrouter.ai/api/v1";
const MP4 = Buffer.from("....ftypmp42 a video");
const USAGE = { model: MODEL, input_tokens: 0, output_tokens: 0, cost_usd: 3.2, cost_source: "provider" as const };

const dbName = uniqueDbName("agent_platform_video_jobs");
const previousStream = generationLive.streamCompletion;
/** The last message of each model call, in order. */
const lastMessages: string[] = [];
/** The key each provider request carried, in order. */
const keys: string[] = [];

let database: Database;
let app: FastifyInstance;
let loop: GenerationLoop;
let videos: RunVideos;
let agentId: string;

/** A provider whose every job is completed at 3.20 dollars and whose videos download. */
const provider = (async (url: string | URL | Request, init?: RequestInit) => {
  keys.push(String((init?.headers as Record<string, string> | undefined)?.Authorization ?? ""));
  if (String(url).endsWith("/content?index=0")) {
    return new Response(MP4, { headers: { "content-type": "video/mp4" } });
  }
  return new Response(JSON.stringify({ status: "completed", unsigned_urls: [`${String(url)}/content?index=0`], usage: { cost: 3.2 } }));
}) as typeof fetch;

before(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  generationLive.streamCompletion = async function* stream(request) {
    const last = request.messages.at(-1);
    lastMessages.push(typeof last?.content === "string" ? last.content : "");
    yield ["done", completionReply("shared the video")];
  };
  database = await connect(await createIsolatedDatabase(dbName));
  await connectModelProvider(database.pool, "org_home", "deepinfra");
  await connectModelProvider(database.pool, "org_home", "openrouter", { apiKey: "sk-or-video-key" });
  const notes = new NotesStore(tempDir("guilds-video-notes-"), templatesRoot());
  const root = tempDir("guilds-video-ws-");
  await notes.ensureSystemPrompt();
  loop = generationLoop(database.pool, {
    mcp: mcpPool(database.pool),
    notes,
    workspaceRoot: root,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: new ExportSandboxes(root),
    artifacts: artifactStore(database.pool, notes.templates),
  });
  videos = new RunVideos({
    db: runVideosDatabase(database.pool),
    credentials: loop.credentials,
    events: loop.events,
    generations: loop.generations,
    machines: loop.machines,
    starter: loop,
    fetch: provider,
  });
  app = await buildApp(database, {
    db: database.pool,
    notes,
    scripts: agentScripts(database.pool),
    schedules: agentSchedules(database.pool),
    generation: loop,
  });
  const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: OWNER, payload: { name: "video-jobs" } });
  assert.equal(guild.statusCode, 201, guild.body);
  const agent = await app.inject({
    method: "POST",
    url: `/api/guilds/${String(guild.json().id)}/agents`,
    headers: OWNER,
    payload: { name: "filmer", config: { model: TEST_MODEL, browser: false, video_model: MODEL, max_video_seconds: 6 } },
  });
  assert.equal(agent.statusCode, 201, agent.body);
  agentId = String(agent.json().id);
  assert.equal(agent.json().config.video_model, MODEL);
  assert.equal(agent.json().config.max_video_seconds, 6);
});

beforeEach(async () => {
  lastMessages.length = 0;
  keys.length = 0;
  await database.pool.query("DELETE FROM video_jobs");
});

after(async () => {
  generationLive.streamCompletion = previousStream;
  await loop.close();
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

/** An idle direct run of the agent, then given `status` and `errors`. */
async function seedRun(status: string, errors: RunError[] = []): Promise<string> {
  const created = await loop.runs.createRun(agentId, null);
  await database.pool.query("UPDATE runs SET status = $2, errors = $3::jsonb WHERE id = $1", [created.id, status, JSON.stringify(errors)]);
  return created.id;
}

/** A pending video job of the run. */
async function startJob(runId: string, homePath = "videos/fox.mp4"): Promise<string> {
  const jobId = newId("vid");
  await insertVideoJob(
    database.pool,
    { jobId, runId, agentId, model: MODEL, pollingUrl: `${BASE}/videos/${jobId}`, prompt: "a fox runs", homePath, setToolCallId: "call_video" },
    new Date(),
  );
  return jobId;
}

async function jobRow(jobId: string) {
  const result = await database.pool.query<{ state: string; bytes: number | null; error: string | null; usage: unknown; closed_at: string | null }>(
    "SELECT state, bytes, error, usage, closed_at FROM video_jobs WHERE id = $1",
    [jobId],
  );
  const row = result.rows[0];
  assert.ok(row, `video job ${jobId}`);
  return row;
}

async function agentUsage(): Promise<{ cost: number; calls: number }> {
  const usage = await getUsage(database.pool, "agent", agentId);
  return { cost: Number(usage?.cost_usd ?? 0), calls: Number(usage?.calls ?? 0) };
}

describe("video jobs", { concurrency: 1 }, () => {
  test("a run has one pending video, and its jobs are counted", async () => {
    const runId = await seedRun("active");
    assert.deepEqual(await countRunVideoJobs(database.pool, runId), { started: 0, pending: 0 });
    const first = await startJob(runId);
    assert.deepEqual(await countRunVideoJobs(database.pool, runId), { started: 1, pending: 1 });
    await assert.rejects(startJob(runId), /video_jobs_one_pending/);
    await settleVideoJob(database.pool, first, { bytes: null, usage: null, error: "blocked" }, new Date());
    await startJob(runId);
    assert.deepEqual(await countRunVideoJobs(database.pool, runId), { started: 2, pending: 1 });
  });

  test("a made video lands in the agent's home, and its run, reopened, takes a turn that opens with the Video message and counts its cost", async () => {
    const runId = await seedRun("completed");
    const jobId = await startJob(runId);
    const before = await agentUsage();
    await videos.tick();
    await loop.generations.task(runId);

    assert.deepEqual(keys, ["Bearer sk-or-video-key", "Bearer sk-or-video-key"], "the job is asked about and downloaded with the organisation's key");
    const home = await loop.machines.agentWorkspace(await getAgent(database.pool, agentId));
    assert.equal(typeof home, "string");
    assert.deepEqual(readFileSync(path.join(String(home), "videos", "fox.mp4")), MP4);
    const job = await jobRow(jobId);
    assert.equal(job.state, "delivered");
    assert.equal(job.bytes, MP4.length);
    assert.deepEqual(job.usage, USAGE);

    const messages = await listMessages(database.pool, runId);
    const message = messages.find((row) => row.metadata.source === "video");
    assert.ok(message);
    assert.equal(message.metadata.video_id, jobId);
    assert.equal(message.metadata.reopened_run, true);
    assert.deepEqual(message.metadata.video_usage, USAGE);
    assert.equal(Number(message.cost_usd), 3.2);
    assert.ok(typeof message.payload.content === "string");
    const info = JSON.parse(message.payload.content.slice("Video: ".length)) as Record<string, unknown>;
    assert.equal(info.status, "ready");
    assert.equal(info.home_path, `/home/${agentId}/videos/fox.mp4`);
    assert.equal(info.cost_usd, 3.2);
    assert.ok(lastMessages[0]?.startsWith("Video: "), "the model reads the Video message");
    assert.equal(messages.at(-1)?.payload.role, "assistant");
    assert.equal((await getRun(database.pool, runId))?.status, "completed", "a reopened run completes again");

    const spent = await agentUsage();
    assert.equal(Math.round((spent.cost - before.cost) * 100) / 100, 3.2);
    assert.ok(spent.calls - before.calls >= 1);

    await videos.tick();
    assert.equal((await listMessages(database.pool, runId)).filter((row) => row.metadata.source === "video").length, 1, "a delivered job is told once");
  });

  test("a failed job tells its run why, at no cost", async () => {
    const runId = await seedRun("active");
    const jobId = await startJob(runId);
    await settleVideoJob(database.pool, jobId, { bytes: null, usage: null, error: "blocked by moderation" }, new Date());
    const before = await agentUsage();
    await videos.tick();
    await loop.generations.task(runId);
    const message = (await listMessages(database.pool, runId)).find((row) => row.metadata.source === "video");
    assert.ok(message && typeof message.payload.content === "string");
    assert.equal(message.metadata.reopened_run, false);
    assert.equal(message.metadata.video_usage, undefined);
    assert.equal(message.cost_usd, null);
    assert.match(message.payload.content, /"status": "failed"/);
    assert.match(message.payload.content, /blocked by moderation/);
    assert.equal((await getRun(database.pool, runId))?.status, "active");
    assert.equal((await agentUsage()).cost, before.cost);
  });

  test("the video of a run that ended on a terminal cap still lands and is counted, and the run takes no turn", async () => {
    const cap: RunError = { at: new Date().toISOString(), generation: 1, operation: "generation.max_tool_calls", error_type: "RunLimitError", message: "limit" };
    const runId = await seedRun("completed", [cap]);
    const jobId = await startJob(runId, "capped.mp4");
    const before = await agentUsage();
    await videos.tick();
    const job = await jobRow(jobId);
    assert.equal(job.state, "dropped");
    assert.ok(job.closed_at);
    assert.equal((await listMessages(database.pool, runId)).some((row) => row.metadata.source === "video"), false);
    assert.deepEqual(lastMessages, []);
    const spent = await agentUsage();
    assert.equal(Math.round((spent.cost - before.cost) * 100) / 100, 3.2);
    assert.equal(spent.calls - before.calls, 1);
  });
});
