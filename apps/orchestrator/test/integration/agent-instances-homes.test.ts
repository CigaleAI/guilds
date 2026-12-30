import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { ArtifactFiles } from "../../src/artifacts/files.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { getAgent } from "../../src/db/agents.js";
import type { Database } from "../../src/db/client.js";
import { insertInstance, newInstanceId } from "../../src/db/instances.js";
import { insertMachine } from "../../src/db/machines.js";
import { listMessages, mergeRunMetadata } from "../../src/db/runs.js";
import { insertVideoJob } from "../../src/db/videos.js";
import { generationLive } from "../../src/generation/completion.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import type { GenerationSandboxes } from "../../src/generation/machines.js";
import { RunVideos, runVideosDatabase } from "../../src/generation/videos.js";
import { MemoryBlobStore } from "../../src/lib/blob-store.js";
import { sleep } from "../../src/lib/event.js";
import { newId } from "../../src/lib/ids.js";
import type { InstanceId } from "../../src/lib/instance-ids.js";
import type { ModelRequest } from "../../src/llm/completion.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { MountedWorkspace } from "../../src/sandbox/workspace.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { helperAnswer } from "../helpers/code-sandbox.js";
import type { RuntimeSpec } from "../../src/sandbox/runtime.js";
import { completionCalling, completionReply, toolCall } from "../helpers/generation.js";
import { ExportSandboxes } from "../helpers/live.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// Agent instances: a run's tools reach the home of the instance it works from, never the primary's,
// on a mounted workspace and on a provider with storage of its own. Both homes hold files of the
// same names, so a tool reaching the wrong one reads, writes or removes the other's.

const OWNER = {
  "X-Guilds-User": "user_operator",
  "X-Guilds-Org": "org_home",
  "content-type": "application/json",
};
const VIDEO_MODEL = "openrouter/google/veo-3.1";
const MP4 = Buffer.from("....ftypmp42 a video");
const previousStream = generationLive.streamCompletion;

/** A planned tool call: its arguments, or how they follow from the last tool result. */
type Planned = { name: string; args: (lastResult: string) => Record<string, unknown> };
/** The tool calls the model makes next, one per model call; it answers with text once none are left. */
const plannedCalls: Planned[] = [];
/** Runs before the provider hands a video over; a test moves the agent there. */
let beforeDownload: () => Promise<void> = async () => undefined;

/** A provider whose every job is completed and whose videos download, after `beforeDownload`. */
const provider = (async (url: string | URL | Request) => {
  if (String(url).endsWith("/content?index=0")) {
    await beforeDownload();
    return new Response(MP4, { headers: { "content-type": "video/mp4" } });
  }
  return new Response(JSON.stringify({ status: "completed", unsigned_urls: [`${String(url)}/content?index=0`], usage: { cost: 1 } }));
}) as typeof fetch;

before(() => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  generationLive.streamCompletion = async function* stream(request: ModelRequest) {
    const last = request.messages.at(-1);
    const planned = plannedCalls.shift();
    if (planned === undefined) {
      yield ["done", completionReply("done")];
      return;
    }
    const lastResult = last?.role === "tool" && typeof last.content === "string" ? last.content : "";
    yield ["done", completionCalling([toolCall(newId("call"), planned.name, planned.args(lastResult))])];
  };
});

after(() => {
  generationLive.streamCompletion = previousStream;
});

for (const kind of ["mounted", "remote"] as const) {
  describe(`instance homes on a ${kind} workspace`, { concurrency: 1 }, () => {
    const dbName = uniqueDbName(`agent_platform_instance_homes_${kind}`);
    let database: Database;
    let app: FastifyInstance;
    let loop: GenerationLoop;
    let videos: RunVideos;
    let agentId: string;
    let second: InstanceId;
    /** Where a machine keeps its homes: the orchestrator's root, or the provider's own storage. */
    let homesRoot: string;

    before(async () => {
      database = await connect(await createIsolatedDatabase(dbName));
      await connectModelProvider(database.pool, "org_home", "deepinfra");
      await connectModelProvider(database.pool, "org_home", "openrouter", { apiKey: "sk-or-homes" });
      const notes = new NotesStore(tempDir("guilds-homes-notes-"), templatesRoot());
      await notes.ensureSystemPrompt();
      const root = tempDir("guilds-homes-ws-");
      homesRoot = kind === "mounted" ? root : tempDir("guilds-homes-remote-");
      const remoteRoot = homesRoot;
      class Worker extends MountedWorkspace {
        constructor(machineId: string) {
          super(remoteRoot, machineId, { hostId: "west", volume: "disk", generation: "1" });
        }
      }
      const sandboxes = kind === "mounted"
        ? new ExportSandboxes(root)
        : Object.assign(new ExportSandboxes(root), { workspace: async (machineId: string) => new Worker(machineId) });
      const artifacts = artifactStore(database.pool, notes.templates);
      loop = generationLoop(database.pool, {
        mcp: mcpPool(database.pool),
        notes,
        workspaceRoot: root,
        harnessMcpUrl: "http://127.0.0.1:8090",
        sandboxes: sandboxes as unknown as GenerationSandboxes,
        artifacts,
        files: new ArtifactFiles(artifacts, new MemoryBlobStore()),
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
      const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: OWNER, payload: { name: `homes-${kind}` } });
      assert.equal(guild.statusCode, 201, guild.body);
      const agent = await app.inject({
        method: "POST",
        url: `/api/guilds/${String(guild.json().id)}/agents`,
        headers: OWNER,
        payload: { name: `homes-${kind}`, config: { model: TEST_MODEL, browser: false, video_model: VIDEO_MODEL, max_video_seconds: 6 } },
      });
      assert.equal(agent.statusCode, 201, agent.body);
      agentId = String(agent.json().id);
      const primary = await getAgent(database.pool, agentId);
      assert.ok(primary);
      second = newInstanceId();
      await insertInstance(
        database.pool,
        { id: second, agentId, ordinal: 2, machineId: primary.machine_id, state: "ready" },
        new Date(),
      );
    });

    after(async () => {
      await loop.close();
      await app.close();
      await database.close();
      await dropIsolatedDatabase(dbName);
    });

    /** The home of `instanceId` on the machine the agent is on now. */
    async function home(instanceId: string): Promise<string> {
      const agent = await getAgent(database.pool, agentId);
      assert.ok(agent);
      return path.join(homesRoot, agent.home_machine_id, instanceId);
    }

    /** Writes `content` at `file` in the instance's home. */
    async function seed(instanceId: string, file: string, content: string): Promise<void> {
      const dir = await home(instanceId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, file), content);
    }

    async function idle(): Promise<void> {
      for (let attempt = 0; attempt < 400 && loop.isAgentBusy(agentId); attempt += 1) {
        await sleep(25);
      }
      assert.equal(loop.isAgentBusy(agentId), false);
    }

    /** Runs a turn of a run on the second instance, the model making `calls`; returns the run's tool results. */
    async function onSecond(calls: Planned[]): Promise<string[]> {
      plannedCalls.push(...calls);
      const started = await app.inject({
        method: "POST",
        url: `/api/agents/${agentId}/runs`,
        headers: OWNER,
        payload: { message: "work in your home", instance_id: second },
      });
      assert.equal(started.statusCode, 202, started.body);
      const runId = String(started.json().id);
      await loop.generations.task(runId);
      await idle();
      assert.deepEqual(plannedCalls, [], "every planned call was made");
      const messages = await listMessages(database.pool, runId);
      return messages.filter((row) => row.payload.role === "tool").map((row) => String(row.payload.content));
    }

    test("a later message of a run on #2 makes #2's home again when it is missing, and never the primary's", { timeout: 60_000 }, async () => {
      const run = await loop.runs.createRun(agentId, null, [], { instanceId: second });
      for (const instanceId of [agentId, second]) rmSync(await home(instanceId), { recursive: true, force: true });
      const sent = await app.inject({ method: "POST", url: `/api/runs/${run.id}/messages`, headers: OWNER, payload: { content: "go on" } });
      assert.ok(sent.statusCode < 300, sent.body);
      await idle();
      assert.deepEqual((await app.inject({ method: "GET", url: `/api/runs/${run.id}`, headers: OWNER })).json().errors, []);
      assert.equal(existsSync(await home(second)), true, "the generation made the home it works in");
      assert.equal(existsSync(await home(agentId)), false, "the primary's home is not its to make");
    });

    /** A completed run on the second instance whose one turn changed the repository `app`. */
    async function changedRun(): Promise<string> {
      const run = await loop.runs.createRun(agentId, null, [], { instanceId: second });
      const change = {
        name: "app", branch: "main", head_sha: "b", start_branch: "main", start_head_sha: "a",
        start_sha: "c", end_sha: "d", files_changed: 1, insertions: 1, deletions: 0,
      };
      await mergeRunMetadata(database.pool, run.id, { turn_changes: [{ call_id: "turn_1", generation: 1, repos: [change] }] }, new Date());
      await database.pool.query("UPDATE runs SET status = 'completed' WHERE id = $1", [run.id]);
      return run.id;
    }

    test("a turn's diff of a run on #2 is read from #2's home", { timeout: 60_000 }, async (t) => {
      const runId = await changedRun();
      const workingDirectories: unknown[] = [];
      const run = async (_command: string, options: { workingDirectory?: string; envs?: Record<string, string> }) => {
        workingDirectories.push(options.workingDirectory);
        return helperAnswer({ truncated: false }, `diff in ${options.envs?.GUILDS_AGENT_HOME}`);
      };
      const [seat] = (await database.pool.query<{ machine_id: string }>("SELECT machine_id FROM agents WHERE id = $1", [agentId])).rows;
      assert.equal(await loop.runtimes.stop({ agentId, instanceId: second, machineId: seat?.machine_id ?? "" }), null);
      t.mock.method(loop.machines.sandboxes, "ensure", async (spec: RuntimeSpec) => ({ sandbox: { id: "sbx_diff", commands: { run } }, creation: "rt_diff", machineId: spec.machine.id }));
      const diff = await app.inject({ method: "GET", url: `/api/runs/${runId}/turns/turn_1/changes/app/diff`, headers: OWNER });
      assert.equal(diff.statusCode, 200, diff.body);
      assert.deepEqual(diff.json(), { repository: "app", diff: `diff in /home/${second}`, truncated: false });
      assert.deepEqual(workingDirectories, [`/home/${second}`], "the helper starts in #2's home");
    });

    test("a turn's diff of a run whose instance was removed is 409, the machine not woken", { timeout: 60_000 }, async (t) => {
      const runId = await changedRun();
      await database.pool.query("UPDATE runs SET instance_id = NULL WHERE id = $1", [runId]);
      const ensure = t.mock.method(loop.machines.sandboxes, "ensure");
      const connect = t.mock.method(loop.machines.sandboxes, "connectRunning");
      const diff = await app.inject({ method: "GET", url: `/api/runs/${runId}/turns/turn_1/changes/app/diff`, headers: OWNER });
      assert.equal(diff.statusCode, 409, diff.body);
      assert.match(diff.body, /this run's instance was removed/);
      assert.deepEqual([ensure.mock.callCount(), connect.mock.callCount()], [0, 0]);
    });

    test("the file tools of a run on #2 read and write #2's home only", { timeout: 60_000 }, async () => {
      await seed(agentId, "report.txt", "primary's report");
      await seed(second, "report.txt", "second's report");
      const results = await onSecond([
        { name: "file_put", args: () => ({ home_path: "report.txt", description: "the report", name: `report-${kind}.txt` }) },
        { name: "file_fetch", args: (shared) => ({ path: shared.split("\n")[0], home_path: "fetched.txt" }) },
      ]);
      assert.equal(results.length, 2, results.join("\n"));
      assert.equal(readFileSync(path.join(await home(second), "fetched.txt"), "utf8"), "second's report", "#2 shared its own file, and the copy came back to it");
      assert.equal(existsSync(path.join(await home(agentId), "fetched.txt")), false, "nothing lands in the primary's home");
      assert.equal(readFileSync(path.join(await home(agentId), "report.txt"), "utf8"), "primary's report");
    });

    test("secret_store on #2 reads and removes #2's value file, the primary's of the same name kept", { timeout: 60_000 }, async () => {
      await seed(agentId, "value.txt", "primary-value");
      await seed(second, "value.txt", "second-value");
      const results = await onSecond([
        { name: "secret_store", args: () => ({ name: `HOME_SECRET_${kind.toUpperCase()}`, description: "a value", file: "value.txt" }) },
      ]);
      assert.match(results[0] ?? "", /"stored"/, results.join("\n"));
      assert.equal(existsSync(path.join(await home(second), "value.txt")), false, "#2's value file is removed");
      assert.equal(readFileSync(path.join(await home(agentId), "value.txt"), "utf8"), "primary-value", "the primary's file is untouched");
      const stored = await database.pool.query<{ id: string }>(
        "SELECT id FROM secrets WHERE name = $1",
        [`HOME_SECRET_${kind.toUpperCase()}`],
      );
      assert.equal(stored.rowCount, 1);
    });

    test("a video of a run on #2 lands in #2's home when the agent changes machine while the video downloads", { timeout: 60_000 }, async () => {
      const run = await loop.runs.createRun(agentId, null, [], { instanceId: second });
      await database.pool.query("UPDATE runs SET status = 'completed' WHERE id = $1", [run.id]);
      const jobId = newId("vid");
      await insertVideoJob(
        database.pool,
        { jobId, runId: run.id, agentId, model: VIDEO_MODEL, pollingUrl: `https://openrouter.ai/api/v1/videos/${jobId}`, prompt: "a fox", homePath: "videos/fox.mp4", setToolCallId: "call_video" },
        new Date(),
      );
      const from = await home(second);
      const target = (await insertMachine(
        database.pool,
        "org_home",
        { name: `homes-${kind}-target`, box: "standard", cpu: null, memory_mib: null, max_workspace_mib: 4096 },
        new Date(),
      )).id;
      beforeDownload = async () => {
        beforeDownload = async () => undefined;
        await loop.machines.assignMachine(agentId, target);
      };
      await videos.tick();
      await idle();

      assert.equal((await getAgent(database.pool, agentId))?.machine_id, target, "the agent changed machine during the download");
      assert.equal(await home(second), from, "its home stays where it is");
      assert.deepEqual(readFileSync(path.join(from, "videos", "fox.mp4")), MP4);
      assert.equal(existsSync(path.join(await home(agentId), "videos", "fox.mp4")), false, "not in the primary's home");
    });
  });
}
