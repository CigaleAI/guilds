import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import { usageDelta } from "../../src/db/usage.js";
import type { VideoJobRow, VideoOutcome } from "../../src/db/videos.js";
import type { ActiveGenerations } from "../../src/generation/active-generations.js";
import { ConflictError } from "../../src/generation/errors.js";
import type { AgentMachines } from "../../src/generation/machines.js";
import { RunVideos, type RunVideosDatabase, type VideoDeliveryQueries } from "../../src/generation/videos.js";
import type { ModelCredentialsProvider, ModelUsage } from "../../src/llm/credentials.js";
import { listMediaModels, MediaError } from "../../src/llm/media.js";
import { providerById } from "../../src/llm/providers.js";
import { downloadVideo, pollVideo, startVideo, type VideoRequest } from "../../src/llm/videos.js";
import { invokeTool } from "../../src/toolbox/index.js";
import { createToolRun } from "../../src/toolbox/types.js";
import { MAX_RUN_VIDEOS, VIDEO_DOWNLOAD_ATTEMPTS, videoHomePath, videoUserMessage } from "../../src/videos/rules.js";
import { VideoService } from "../../src/videos/service.js";
import { tempDir } from "../helpers/env.js";
import { AGENT_CONFIG, agentRow, runSnapshot } from "../helpers/generation.js";
import { toolFixture } from "../helpers/toolbox.js";

const MODEL = "openrouter/google/veo-3.1";
const BASE = "https://openrouter.ai/api/v1";
const POLLING = `${BASE}/videos/job_1`;
const CONTENT = `${BASE}/videos/job_1/content?index=0`;
const MP4 = Buffer.from("....ftypmp42 a video");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PNG_URL = `data:image/png;base64,${PNG.toString("base64")}`;
const OPENROUTER = providerById("openrouter");
assert.ok(OPENROUTER);
const NEVER = new AbortController().signal;
const KEY = { apiKey: "or-key" };
const USAGE = { model: MODEL, input_tokens: 0, output_tokens: 0, cost_usd: 3.2, cost_source: "provider" as const };

/** One request a fake provider received: its method and address, its key, and its body. */
type Received = { method: string; url: string; key: string; body: Record<string, unknown> | null };

/** A fetch that answers each request with `answer` of its address, keeping what it was sent in `received`. */
function fakeFetch(answer: (url: string) => Response, received: Received[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    received.push({
      method: init?.method ?? "GET",
      url: String(url),
      key: String(headers.Authorization ?? "").replace("Bearer ", ""),
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    });
    return answer(String(url));
  }) as typeof fetch;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function clip(overrides: Partial<VideoRequest> = {}): VideoRequest {
  return {
    model: MODEL,
    prompt: "a fox runs",
    seconds: 4,
    aspectRatio: null,
    resolution: null,
    audio: null,
    firstFrame: null,
    lastFrame: null,
    references: [],
    ...overrides,
  };
}

const started = () => json({ id: "job_1", polling_url: POLLING, status: "pending" }, 202);

// startVideo

test("a video job is started on the provider's Videos API with the model's own id and only the settings the request names", async () => {
  const received: Received[] = [];
  assert.deepEqual(await startVideo(clip(), { apiKey: " or-key " }, NEVER, fakeFetch(started, received)), {
    jobId: "job_1",
    pollingUrl: POLLING,
  });
  assert.deepEqual(received, [
    { method: "POST", url: `${BASE}/videos`, key: "or-key", body: { model: "google/veo-3.1", prompt: "a fox runs", duration: 4 } },
  ]);

  const full: Received[] = [];
  await startVideo(
    clip({ aspectRatio: "9:16", resolution: "720p", audio: false, firstFrame: "data:a", lastFrame: "data:b", references: ["data:c"] }),
    KEY,
    NEVER,
    fakeFetch(started, full),
  );
  assert.deepEqual(full[0]?.body, {
    model: "google/veo-3.1",
    prompt: "a fox runs",
    duration: 4,
    aspect_ratio: "9:16",
    resolution: "720p",
    generate_audio: false,
    frame_images: [
      { type: "image_url", image_url: { url: "data:a" }, frame_type: "first_frame" },
      { type: "image_url", image_url: { url: "data:b" }, frame_type: "last_frame" },
    ],
    input_references: [{ type: "image_url", image_url: { url: "data:c" } }],
  });
});

test("a start the provider refuses, answers without a job, or cannot be reached for throws a MediaError with the key left out", async () => {
  await assert.rejects(
    startVideo(clip(), KEY, NEVER, fakeFetch(() => json({ error: { message: "no credit for or-key" } }, 402))),
    (error: unknown) => {
      assert.ok(error instanceof MediaError);
      assert.equal(error.message, "OpenRouter refused the video (402): no credit for [REDACTED:API_KEY]");
      return true;
    },
  );
  await assert.rejects(startVideo(clip(), KEY, NEVER, fakeFetch(() => json({ status: "pending" }))), /OpenRouter started no video/);
  await assert.rejects(startVideo(clip(), KEY, NEVER, fakeFetch(() => new Response("<html>"))), /OpenRouter started no video/);
  const unreachable = (async () => {
    throw new TypeError("fetch failed for or-key");
  }) as typeof fetch;
  await assert.rejects(
    startVideo(clip(), KEY, NEVER, unreachable),
    /OpenRouter could not be reached for the video: fetch failed for \[REDACTED:API_KEY\]/,
  );
  await assert.rejects(
    startVideo(clip({ model: "openai/sora" }), KEY, NEVER, fakeFetch(started)),
    /OpenAI does not generate videos/,
  );
});

test("an address the provider names outside its API is refused, so the key goes nowhere else", async () => {
  const elsewhere = () => json({ id: "job_1", polling_url: "https://evil.example/videos/job_1" }, 202);
  await assert.rejects(startVideo(clip(), KEY, NEVER, fakeFetch(elsewhere)), /OpenRouter named an address outside its API for the video/);
  const received: Received[] = [];
  await assert.rejects(
    pollVideo({ model: MODEL, pollingUrl: "https://evil.example/x" }, KEY, NEVER, fakeFetch(started, received)),
    /outside its API/,
  );
  await assert.rejects(
    pollVideo({ model: MODEL, pollingUrl: POLLING }, KEY, NEVER, fakeFetch(() => json({ status: "completed", unsigned_urls: ["https://evil.example/v.mp4"] }))),
    /outside its API/,
  );
  assert.deepEqual(received, []);
});

// pollVideo

test("a polled job is working until it ends, completed with its video's address and cost, or failed with why", async () => {
  const poll = (body: unknown, received: Received[] = []) =>
    pollVideo({ model: MODEL, pollingUrl: POLLING }, KEY, NEVER, fakeFetch(() => json(body), received));
  const received: Received[] = [];
  assert.deepEqual(await poll({ status: "pending" }, received), { status: "working" });
  assert.deepEqual(received, [{ method: "GET", url: POLLING, key: "or-key", body: null }]);
  assert.deepEqual(await poll({ status: "in_progress", progress: 40 }), { status: "working" });
  assert.deepEqual(await poll({ status: "completed", unsigned_urls: [CONTENT], usage: { cost: 3.2, is_byok: false } }), {
    status: "completed",
    contentUrl: CONTENT,
    usage: USAGE,
  });
  assert.deepEqual(await poll({ status: "completed", unsigned_urls: [CONTENT] }), {
    status: "completed",
    contentUrl: CONTENT,
    usage: { ...USAGE, cost_usd: 0, cost_source: "unavailable" },
  });
  assert.deepEqual(await poll({ status: "completed", unsigned_urls: [] }), {
    status: "failed",
    reason: "OpenRouter completed the job without a video",
  });
  assert.deepEqual(await poll({ status: "failed", error: { message: "blocked by moderation" } }), { status: "failed", reason: "blocked by moderation" });
  assert.deepEqual(await poll({ status: "failed", error: "out of capacity" }), { status: "failed", reason: "out of capacity" });
  assert.deepEqual(await poll({ status: "expired" }), { status: "failed", reason: "expired" });
  assert.deepEqual(await poll({ status: "cancelled" }), { status: "failed", reason: "cancelled" });
});

test("a poll the provider refuses or answers with no job throws a MediaError", async () => {
  const job = { model: MODEL, pollingUrl: POLLING };
  await assert.rejects(pollVideo(job, KEY, NEVER, fakeFetch(() => json({ error: { message: "slow down" } }, 429))), /OpenRouter refused the video \(429\): slow down/);
  await assert.rejects(pollVideo(job, KEY, NEVER, fakeFetch(() => json({ id: "job_1" }))), /OpenRouter did not say where the video stands/);
});

// downloadVideo

test("a made video is downloaded with the key, and refused when the provider refuses it or it is too large", async () => {
  const received: Received[] = [];
  const video = () => new Response(MP4, { headers: { "content-type": "video/mp4; codecs=avc1" } });
  const download = { model: MODEL, contentUrl: CONTENT, maxBytes: 1024 };
  assert.deepEqual(await downloadVideo(download, KEY, NEVER, fakeFetch(video, received)), { bytes: MP4, mime: "video/mp4" });
  assert.deepEqual(received, [{ method: "GET", url: CONTENT, key: "or-key", body: null }]);
  const untyped = await downloadVideo(download, KEY, NEVER, fakeFetch(() => new Response(new Uint8Array(MP4), { headers: { "content-type": "" } })));
  assert.equal(untyped.mime, "video/mp4");
  await assert.rejects(downloadVideo(download, KEY, NEVER, fakeFetch(() => new Response("gone", { status: 410 }))), /OpenRouter refused the video \(410\)/);
  await assert.rejects(
    downloadVideo({ ...download, maxBytes: 4 }, KEY, NEVER, fakeFetch(video)),
    new RegExp(`the video is ${MP4.length} bytes, above the 4 a home takes`),
  );
  const declared = () => new Response(MP4, { headers: { "content-length": "9999" } });
  await assert.rejects(downloadVideo(download, KEY, NEVER, fakeFetch(declared)), /the video is 9999 bytes, above the 1024 a home takes/);
});

// listMediaModels

test("a provider's video models are listed from its Videos API, and none for a provider that generates no videos", async () => {
  const received: Received[] = [];
  const listing = () => json({ data: [{ id: "google/veo-3.1", name: "Google: Veo 3.1" }, { id: "alibaba/wan-3.0" }, { name: "no id" }] });
  assert.deepEqual(await listMediaModels(OPENROUTER, "video", fakeFetch(listing, received)), [
    { id: "openrouter/alibaba/wan-3.0", label: "alibaba/wan-3.0" },
    { id: "openrouter/google/veo-3.1", label: "Google: Veo 3.1" },
  ]);
  assert.deepEqual(received, [{ method: "GET", url: `${BASE}/videos/models`, key: "", body: null }]);
  const openai = providerById("openai");
  assert.ok(openai);
  assert.deepEqual(await listMediaModels(openai, "video", fakeFetch(listing)), []);
  await assert.rejects(listMediaModels(OPENROUTER, "video", fakeFetch(() => new Response("no", { status: 503 }))), /OpenRouter did not list its video models \(503\)/);
});

// rules

test("a video lands at the path the agent named under its home, or at videos/<job id>.mp4, and nowhere outside", () => {
  assert.equal(videoHomePath("/home/a_1", null, "vid_1"), "videos/vid_1.mp4");
  assert.equal(videoHomePath("/home/a_1", "  ", "vid_1"), "videos/vid_1.mp4");
  assert.equal(videoHomePath("/home/a_1", "out/fox.mp4", "vid_1"), "out/fox.mp4");
  assert.equal(videoHomePath("/home/a_1", "/home/a_1/out/../fox.mp4", "vid_1"), "fox.mp4");
  for (const outside of ["../a_2/fox.mp4", "/etc/passwd", "/home/a_1", ".", "/home/a_10/fox.mp4"]) {
    assert.throws(() => videoHomePath("/home/a_1", outside, "vid_1"), /home_path must be a file under \/home\/a_1/);
  }
});

function jobRow(overrides: Partial<VideoJobRow> = {}): VideoJobRow {
  return {
    id: "vid_1",
    run_id: "r_1",
    agent_id: "a_1",
    model: MODEL,
    polling_url: POLLING,
    prompt: "a fox runs",
    home_path: "videos/vid_1.mp4",
    state: "pending",
    error: null,
    bytes: null,
    usage: null,
    download_attempts: 0,
    set_tool_call_id: "call_1",
    created_at: "2026-12-18T10:00:00.000Z",
    settled_at: null,
    closed_at: null,
    ...overrides,
  };
}

test("the Video message says where a made video is and what it cost, or why a job failed, and carries its usage", () => {
  const made = jobRow({ state: "delivered", bytes: 20, usage: USAGE });
  const [ready, readyMeta] = videoUserMessage(made, "/home/a_1", 3, true);
  assert.equal(ready.role, "user");
  assert.ok(String(ready.content).startsWith("Video: {"));
  assert.deepEqual(JSON.parse(String(ready.content).slice("Video: ".length)), {
    id: "vid_1",
    status: "ready",
    home_path: "/home/a_1/videos/vid_1.mp4",
    bytes: 20,
    cost_usd: 3.2,
    prompt: "a fox runs",
    asked_at: "2026-12-18T10:00:00.000Z",
  });
  assert.deepEqual(readyMeta, { generation: 3, source: "video", video_id: "vid_1", reopened_run: true, video_usage: USAGE });

  const [failed, failedMeta] = videoUserMessage(jobRow({ error: "blocked by moderation" }), "/home/a_1", 2, false);
  assert.deepEqual(JSON.parse(String(failed.content).slice("Video: ".length)), {
    id: "vid_1",
    status: "failed",
    error: "blocked by moderation",
    cost_usd: null,
    prompt: "a fox runs",
    asked_at: "2026-12-18T10:00:00.000Z",
  });
  assert.deepEqual(failedMeta, { generation: 2, source: "video", video_id: "vid_1", reopened_run: false });
});

test("a video's usage counts as one model call with its cost", () => {
  assert.deepEqual(usageDelta({ video_usage: USAGE }), {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cost_usd: 3.2,
    calls: 1,
    browser_input_tokens: 0,
    browser_output_tokens: 0,
    browser_cost_usd: 0,
    browser_calls: 0,
  });
});

// VideoService

function connected(reported: ModelUsage[] = []): ModelCredentialsProvider {
  return {
    modelCredentials: async (orgId, provider) =>
      orgId === "org_1" && provider === "openrouter"
        ? {
            apiKey: "or-key",
            onUsage: async (usage) => {
              reported.push(usage);
            },
          }
        : null,
  };
}

type FakeJobs = { started: number; pending: number; inserted: Array<Record<string, unknown>> };

/** A video service over a fake agent row with `videoModel`, and a run that started `jobs`. */
function videoService(fetchFn: typeof fetch, jobs: FakeJobs, videoModel: string | null = MODEL, credentials = connected()): VideoService {
  const agent = agentRow({ config: { ...AGENT_CONFIG, video_model: videoModel, max_video_seconds: 8 } });
  return new VideoService({
    db: {
      getAgent: async (agentId) => (agentId === agent.id ? agent : null),
      countRunVideoJobs: async () => ({ started: jobs.started, pending: jobs.pending }),
      insertVideoJob: async (job) => {
        jobs.inserted.push({ ...job });
        return jobRow({ id: job.jobId, home_path: job.homePath });
      },
    },
    credentials,
    fetch: fetchFn,
  });
}

const RUN = createToolRun({ run_id: "r_1", agent_id: "a_1", instance_id: primaryInstanceId("a_1"), guild_id: "guild_1", sandbox: null, secrets: {} });
const { model: _model, ...CLIP } = clip();
const ASK = { clip: CLIP, homePath: null, toolCallId: "call_1" };

test("the video service starts the job on the agent's video model with its organisation's key and records it as pending", async () => {
  const received: Received[] = [];
  const jobs: FakeJobs = { started: 0, pending: 0, inserted: [] };
  const job = await videoService(fakeFetch(started, received), jobs).start(RUN, { ...ASK, homePath: "out/fox.mp4" });
  assert.equal(received[0]?.key, "or-key");
  assert.equal(received[0]?.body?.model, "google/veo-3.1");
  assert.equal(job.home_path, "out/fox.mp4");
  assert.equal(jobs.inserted.length, 1);
  const { jobId, ...recorded } = jobs.inserted[0] ?? {};
  assert.match(String(jobId), /^vid_/);
  assert.deepEqual(recorded, {
    runId: "r_1",
    agentId: "a_1",
    model: MODEL,
    pollingUrl: POLLING,
    prompt: "a fox runs",
    homePath: "out/fox.mp4",
    setToolCallId: "call_1",
  });
});

test("the video service refuses, before any request, what the agent's settings and the run's videos do not allow", async () => {
  const received: Received[] = [];
  const fetchFn = fakeFetch(started, received);
  const none: FakeJobs = { started: 0, pending: 0, inserted: [] };
  await assert.rejects(videoService(fetchFn, none, null).start(RUN, ASK), /video_generate needs a video model in the agent's settings/);
  await assert.rejects(videoService(fetchFn, none).start({ ...RUN, agent_id: "a_gone" }, ASK), /needs a video model/);
  await assert.rejects(
    videoService(fetchFn, none).start(RUN, { ...ASK, clip: { ...CLIP, seconds: 9 } }),
    /seconds must be at most 8, the agent's max_video_seconds/,
  );
  await assert.rejects(
    videoService(fetchFn, { ...none, started: 1, pending: 1 }).start(RUN, ASK),
    /this run has a video being made; it is told when that one is ready/,
  );
  await assert.rejects(
    videoService(fetchFn, { ...none, started: MAX_RUN_VIDEOS }).start(RUN, ASK),
    new RegExp(`this run started the ${MAX_RUN_VIDEOS} videos it may`),
  );
  await assert.rejects(videoService(fetchFn, none).start(RUN, { ...ASK, homePath: "../fox.mp4" }), /home_path must be a file under \/home\/a_1/);
  await assert.rejects(
    videoService(fetchFn, none, MODEL, { modelCredentials: async () => null }).start(RUN, ASK),
    /connect a OpenRouter key on Model keys/,
  );
  assert.deepEqual(received, []);
  assert.deepEqual(none.inserted, []);
});

// video_generate

/** A run's tools over an agent home, with a video service answering from `fetchFn`. */
function videoFixture(fetchFn: typeof fetch) {
  const workspace = path.join(tempDir("guilds-videos-"), "a_1");
  mkdirSync(workspace, { recursive: true });
  const jobs: FakeJobs = { started: 0, pending: 0, inserted: [] };
  const ctx = toolFixture({
    run_id: "r_1",
    agent_id: "a_1",
    guild_id: "guild_1",
    sandbox: null,
    secrets: {},
    workspace_dir: workspace,
    videos: videoService(fetchFn, jobs),
  });
  const call = (args: Record<string, unknown>) =>
    invokeTool(ctx.services, ctx.run, ctx.hooks, { id: "call:1", type: "function", function: { name: "video_generate", arguments: JSON.stringify(args) } });
  return { workspace, call, jobs };
}

test("video_generate starts the job and answers its id and where the video will land, with the frames and references of the home as data URLs", async () => {
  const received: Received[] = [];
  const { workspace, call, jobs } = videoFixture(fakeFetch(started, received));
  writeFileSync(path.join(workspace, "fox.png"), PNG);
  const [message, metadata] = await call({
    prompt: " a fox runs ",
    seconds: 4,
    aspect_ratio: "16:9",
    resolution: "720p",
    audio: true,
    first_frame: "fox.png",
    last_frame: "/home/a_1/fox.png",
    references: ["fox.png"],
  });
  assert.equal(metadata.error, null);
  const result = JSON.parse(String(message.content)) as { video_id: string; status: string; home_path: string };
  assert.match(result.video_id, /^vid_/);
  assert.deepEqual(result, { video_id: result.video_id, status: "pending", home_path: `/home/a_1/videos/${result.video_id}.mp4` });
  assert.equal(jobs.inserted[0]?.setToolCallId, "call:1");
  const image = { type: "image_url", image_url: { url: PNG_URL } };
  assert.deepEqual(received[0]?.body, {
    model: "google/veo-3.1",
    prompt: "a fox runs",
    duration: 4,
    aspect_ratio: "16:9",
    resolution: "720p",
    generate_audio: true,
    frame_images: [{ ...image, frame_type: "first_frame" }, { ...image, frame_type: "last_frame" }],
    input_references: [image],
  });
});

test("video_generate refuses an empty prompt, a frame that is not an image, and a server without video generation, before any request", async () => {
  const received: Received[] = [];
  const { workspace, call } = videoFixture(fakeFetch(started, received));
  writeFileSync(path.join(workspace, "notes.txt"), "plain text");
  const [empty] = await call({ prompt: "  ", seconds: 4 });
  assert.match(String(empty.content), /^ERROR: .*prompt must be a non-empty string/);
  const [notImage] = await call({ prompt: "p", seconds: 4, first_frame: "notes.txt" });
  assert.match(String(notImage.content), /^ERROR: /);
  const [missing] = await call({ prompt: "p", seconds: 4, references: ["nope.png"] });
  assert.match(String(missing.content), /^ERROR: /);
  assert.deepEqual(received, []);

  const bare = toolFixture({ run_id: "r_1", agent_id: "a_1", guild_id: "guild_1", sandbox: null, secrets: {} });
  const [unavailable] = await invokeTool(bare.services, bare.run, bare.hooks, {
    id: "call_1",
    type: "function",
    function: { name: "video_generate", arguments: JSON.stringify({ prompt: "p", seconds: 4 }) },
  });
  assert.match(String(unavailable.content), /^ERROR: .*video generation is not available on this server/);
});

test("a provider's refusal of a video answers ERROR with its message and records no job", async () => {
  const { call, jobs } = videoFixture(fakeFetch(() => json({ error: { message: "duration 4 is not supported" } }, 400)));
  const [message] = await call({ prompt: "p", seconds: 4 });
  assert.match(String(message.content), /^ERROR: .*OpenRouter refused the video \(400\): duration 4 is not supported/);
  assert.deepEqual(jobs.inserted, []);
});

// RunVideos

const NOW = new Date("2026-12-18T10:05:00.000Z");
const LATE = new Date("2026-12-18T12:05:00.000Z");

function runRow(errors: Array<{ operation: string }> = []) {
  return {
    id: "r_1",
    agent_id: "a_1",
    status: "completed" as const,
    kind: "direct" as const,
    config_snapshot: runSnapshot(),
    errors,
    metadata: {},
  };
}

type FakeVideos = {
  pending: VideoJobRow[];
  settled: VideoJobRow[];
  fetch: typeof fetch;
  busy?: boolean;
  capped?: boolean;
  refusal?: Error;
  delivered?: (jobId: string) => VideoJobRow | null;
};

/** A loop's video jobs over a fake store and a provider answering from `fetch`, in a home on disk. */
function fakeVideos(fake: FakeVideos) {
  const home = path.join(tempDir("guilds-run-videos-"), "a_1");
  mkdirSync(home, { recursive: true });
  const calls: string[] = [];
  const outcomes: VideoOutcome[] = [];
  const inserted: Array<{ payload: unknown; metadata: unknown }> = [];
  const reported: ModelUsage[] = [];
  const lifecycle: string[] = [];
  let attempts = 0;
  const agent = agentRow();
  const tx = {
    markVideoJobDelivered: async (jobId: string) => (fake.delivered ?? ((id) => jobRow({ id, state: "delivered", bytes: MP4.length, usage: USAGE })))(jobId),
    reopenForWake: async () => true,
    nextGeneration: async () => 2,
    nextSeq: async () => 7,
    insertMessage: async (message: { runId: string; seq: number; payload: unknown; metadata: unknown }) => {
      inserted.push({ payload: message.payload, metadata: message.metadata });
      return { run_id: message.runId, seq: message.seq };
    },
  } as unknown as VideoDeliveryQueries;
  const db = {
    getAgent: async (agentId: string) => (agentId === agent.id ? agent : null),
    getRun: async () => runRow(fake.capped ? [{ operation: "generation.max_input_tokens" }] : []),
    listPendingVideoJobs: async () => fake.pending,
    listSettledVideoJobs: async () => fake.settled,
    settleVideoJob: async (jobId: string, outcome: VideoOutcome) => {
      calls.push(`settle ${jobId}`);
      outcomes.push(outcome);
      return null;
    },
    countVideoDownloadFailure: async () => {
      attempts += 1;
      return attempts;
    },
    dropVideoJob: async (jobId: string) => {
      calls.push(`drop ${jobId}`);
      return null;
    },
    videoDelivery: async <T>(work: (queries: VideoDeliveryQueries) => Promise<T>) => work(tx),
  } as unknown as RunVideosDatabase;
  const videos = new RunVideos({
    db,
    credentials: connected(reported),
    events: {
      publishCommitted: async (row: { run_id: string; seq: number }) => {
        calls.push(`published ${row.run_id} ${row.seq}`);
      },
    } as unknown as RunVideosServicesEvents,
    generations: {
      isInstanceBusy: () => fake.busy === true,
      withLifecycle: async <T>(agentId: string, mode: string, work: () => Promise<T>) => {
        lifecycle.push(`${agentId} ${mode}`);
        return work();
      },
    } as unknown as ActiveGenerations,
    machines: { agentWorkspace: async () => home } as unknown as AgentMachines,
    starter: {
      beginGeneration: async (runId: string) => {
        calls.push(`begin ${runId}`);
        if (fake.refusal) {
          throw fake.refusal;
        }
      },
      endGeneration: (runId: string) => {
        calls.push(`end ${runId}`);
      },
      generateInBackground: (runId: string, generation: number) => {
        calls.push(`generate ${runId} ${generation}`);
      },
    },
    fetch: fake.fetch,
  });
  return { videos, home, calls, outcomes, inserted, reported, lifecycle };
}

type RunVideosServicesEvents = ConstructorParameters<typeof RunVideos>[0]["events"];

/** A provider whose job is completed and whose video downloads. */
function madeProvider(received: Received[] = []): typeof fetch {
  return fakeFetch(
    (url) => (url === POLLING ? json({ status: "completed", unsigned_urls: [CONTENT], usage: { cost: 3.2 } }) : new Response(MP4)),
    received,
  );
}

test("a pending job whose video is made lands it in the agent's home, settles with its size and cost, and reports the cost", async () => {
  const received: Received[] = [];
  const fake = fakeVideos({ pending: [jobRow()], settled: [], fetch: madeProvider(received) });
  await fake.videos.tick(NOW);
  assert.deepEqual(received.map((request) => request.url), [POLLING, CONTENT]);
  assert.deepEqual(readFileSync(path.join(fake.home, "videos", "vid_1.mp4")), MP4);
  assert.deepEqual(fake.lifecycle, ["a_1 shared"], "the write lands under the agent's shared lifecycle lock");
  assert.deepEqual(fake.calls, ["settle vid_1"]);
  assert.deepEqual(fake.outcomes, [{ bytes: MP4.length, usage: USAGE, error: null }]);
  assert.deepEqual(fake.reported, [
    { run_id: "r_1", model: MODEL, usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 }, cost_usd: 3.2, cost_source: "provider" },
  ]);
});

test("a pending job the provider still works on stays pending, and is given up once it is older than a job may be", async () => {
  const working = fakeFetch(() => json({ status: "in_progress" }));
  const young = fakeVideos({ pending: [jobRow()], settled: [], fetch: working });
  await young.videos.tick(NOW);
  assert.deepEqual(young.calls, []);
  const old = fakeVideos({ pending: [jobRow()], settled: [], fetch: working });
  await old.videos.tick(LATE);
  assert.deepEqual(old.outcomes, [{ bytes: null, usage: null, error: "the provider did not finish the video in time" }]);
});

test("a pending job that failed at the provider settles with why, and nothing is reported", async () => {
  const fake = fakeVideos({ pending: [jobRow()], settled: [], fetch: fakeFetch(() => json({ status: "failed", error: "blocked by moderation" })) });
  await fake.videos.tick(NOW);
  assert.deepEqual(fake.outcomes, [{ bytes: null, usage: null, error: "blocked by moderation" }]);
  assert.deepEqual(fake.reported, []);
});

test("a job the provider cannot be asked about stays pending and the next job is still settled, then is given up once too old", async () => {
  const refusing = fakeFetch((url) => (url === POLLING ? json({ error: { message: "slow down" } }, 429) : json({ status: "failed", error: "no" })));
  const other = jobRow({ id: "vid_2", polling_url: `${BASE}/videos/job_2` });
  const fake = fakeVideos({ pending: [jobRow(), other], settled: [], fetch: refusing });
  await fake.videos.tick(NOW);
  assert.deepEqual(fake.calls, ["settle vid_2"]);
  const late = fakeVideos({ pending: [jobRow()], settled: [], fetch: refusing });
  await late.videos.tick(LATE);
  assert.deepEqual(late.outcomes, [{ bytes: null, usage: null, error: "the video was given up: OpenRouter refused the video (429): slow down" }]);
});

test("a made video that cannot be saved is tried again, then given up with its cost kept and reported", async () => {
  const gone = fakeFetch((url) => (url === POLLING ? json({ status: "completed", unsigned_urls: [CONTENT], usage: { cost: 3.2 } }) : new Response("gone", { status: 410 })));
  const fake = fakeVideos({ pending: [jobRow()], settled: [], fetch: gone });
  for (let attempt = 1; attempt < VIDEO_DOWNLOAD_ATTEMPTS; attempt += 1) {
    await fake.videos.tick(NOW);
  }
  assert.deepEqual(fake.calls, []);
  assert.deepEqual(fake.reported, []);
  await fake.videos.tick(NOW);
  assert.deepEqual(fake.outcomes, [
    { bytes: null, usage: USAGE, error: "the video was made but could not be saved: OpenRouter refused the video (410)" },
  ]);
  assert.equal(fake.reported.length, 1);
});

test("a settled job opens the next generation of its run with the Video message, reopening the run", async () => {
  const fake = fakeVideos({ pending: [], settled: [jobRow({ state: "settled" })], fetch: madeProvider() });
  await fake.videos.tick(NOW);
  assert.deepEqual(fake.calls, ["begin r_1", "published r_1 7", "generate r_1 2"]);
  assert.equal(fake.inserted.length, 1);
  assert.deepEqual(fake.inserted[0]?.metadata, { generation: 2, source: "video", video_id: "vid_1", reopened_run: true, video_usage: USAGE });
});

test("a settled job waits while its agent is busy or refused, and frees the agent when it is no longer settled", async () => {
  const busy = fakeVideos({ pending: [], settled: [jobRow({ state: "settled" })], fetch: madeProvider(), busy: true });
  await busy.videos.tick(NOW);
  assert.deepEqual(busy.calls, []);
  const taken = fakeVideos({ pending: [], settled: [jobRow({ state: "settled" })], fetch: madeProvider(), refusal: new ConflictError("agent is already generating") });
  await taken.videos.tick(NOW);
  assert.deepEqual(taken.calls, ["begin r_1"]);
  const raced = fakeVideos({ pending: [], settled: [jobRow({ state: "settled" })], fetch: madeProvider(), delivered: () => null });
  await raced.videos.tick(NOW);
  assert.deepEqual(raced.calls, ["begin r_1", "end r_1"]);
  assert.deepEqual(raced.inserted, []);
});

test("a settled job of a run that ended on a terminal cap is dropped, and the run takes no turn", async () => {
  const fake = fakeVideos({ pending: [], settled: [jobRow({ state: "settled" })], fetch: madeProvider(), capped: true });
  await fake.videos.tick(NOW);
  assert.deepEqual(fake.calls, ["drop vid_1"]);
});
