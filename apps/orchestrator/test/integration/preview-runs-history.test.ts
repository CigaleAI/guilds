import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { getOrgDefaultModel } from "../../src/db/orgs.js";
import type { RunSummaryView } from "../../src/db/views.js";
import { generationLoop } from "../../src/generation/index.js";
import { orchestratorRoot } from "../../src/lib/paths.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import type { ScheduleItem } from "../../src/schedules/item.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { ExportSandboxes } from "../helpers/live.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { RUNS_HISTORY_FOLDER, startHistoryModel, type HistoryToolCall } from "../helpers/runs-history.js";

const TESTERS = ["dev", "lead", "emmanuel"];
/** An endpoint where nothing listens. */
const DEAD_URL = "http://127.0.0.1:9/v1";
/** How long the scripted model of these tests takes for a slow reply. */
const SLOW_MS = 1_000;
/** The first messages of the seeded chat runs, newest first. */
const CHAT_NEWEST_FIRST = Array.from({ length: 12 }, (_, index) => `test-old-${String(12 - index).padStart(2, "0")}`);

type SeedRun = { ok: boolean; output: string };
type NamedRow = { id: string; name: string };
/** A message of a run, as the API lists it. */
type RunRow = {
  payload: { role: string; content: string; tool_calls?: HistoryToolCall[]; tool_call_id?: string };
  metadata: { tool_name?: string; error?: string | null };
};
type PreviewBox = Awaited<ReturnType<typeof openPreviewBox>>;

/** An orchestrator serving on this machine, and the scripted model. */
async function openPreviewBox() {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const dbName = uniqueDbName("agent_platform_preview_runs_history");
  const databaseUrl = await createIsolatedDatabase(dbName);
  const database = await connect(databaseUrl);
  const db = database.pool;
  const model = await startHistoryModel(SLOW_MS);
  const notes = new NotesStore(tempDir("guilds-preview-runs-history-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const artifacts = artifactStore(db, templatesRoot());
  const workspaceRoot = tempDir("guilds-preview-runs-history-ws-");
  const mcp = mcpPool(db);
  const loop = generationLoop(db, {
    mcp,
    notes,
    artifacts,
    workspaceRoot,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: new ExportSandboxes(workspaceRoot),
  });
  const app = await buildApp(database, {
    db,
    notes,
    artifacts,
    mcp,
    scripts: agentScripts(db),
    schedules: agentSchedules(db),
    generation: loop,
  });
  const { port } = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
  await connectModelProvider(db, "org_home", "deepinfra", { models: [TEST_MODEL] });

  const send = async (method: "GET" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) => {
    const response = await app.inject({ method, url, ...(payload ? { payload } : {}) });
    assert.ok(response.statusCode < 300, `${method} ${url}: ${response.statusCode} ${response.body}`);
    return response.json();
  };
  await send("PUT", "/api/orgs/org_home/default-model", { model: TEST_MODEL });

  /** Runs the seed as scripts/preview-stack.sh does in the orchestrator's container. */
  const seedHistory = async (modelUrl = model.url): Promise<SeedRun> =>
    promisify(execFile)(
      process.execPath,
      ["--import", "tsx", path.join(RUNS_HISTORY_FOLDER, "seed.ts"), "org_home", modelUrl],
      { cwd: orchestratorRoot(import.meta.url), env: { ...process.env, DATABASE_URL: databaseUrl, PORT: port } },
    ).then(
      ({ stdout }) => ({ ok: true, output: stdout }),
      (error: Error & { stderr: string }) => ({ ok: false, output: error.stderr }),
    );
  const guildNames = async (): Promise<string[]> =>
    (await send("GET", "/api/guilds")).map((guild: NamedRow) => guild.name).toSorted();
  /** The one agent of a tester's guild. */
  const agentOf = async (tester: string): Promise<NamedRow> => {
    const guilds: NamedRow[] = await send("GET", "/api/guilds");
    const guildId = String(guilds.find(({ name }) => name === `test-runs-${tester}`)?.id);
    const [agent, ...others]: NamedRow[] = await send("GET", `/api/guilds/${guildId}/agents`);
    assert.ok(agent);
    assert.deepEqual(others, []);
    return agent;
  };
  /** The agent's runs, as the app's session list reads them. */
  const runSummaries = (agentId: string): Promise<RunSummaryView[]> =>
    send("GET", `/api/agents/${agentId}/runs?view=summary`);
  const runRows = (runId: string): Promise<RunRow[]> => send("GET", `/api/runs/${runId}/messages`);
  /** The last two messages of a run: in a finished run of one generation, what opened it and its reply. */
  const lastExchange = async (runId: string): Promise<RunRow["payload"][]> => {
    const rows = await runRows(runId);
    return rows.map((row) => row.payload).slice(-2);
  };
  const close = async () => {
    await loop.close();
    await app.close();
    await model.close();
    await database.close();
    await dropIsolatedDatabase(dbName);
  };
  return { db, loop, send, seedHistory, guildNames, agentOf, runSummaries, runRows, lastExchange, close };
}

/** Runs `body` on a preview of its own, dropped afterwards. */
function testOnPreview(name: string, body: (box: PreviewBox) => Promise<void>): void {
  test(name, { timeout: 120_000 }, async () => {
    const box = await openPreviewBox();
    try {
      await body(box);
    } finally {
      await box.close();
    }
  });
}

testOnPreview("each tester's agent has thirteen finished runs, newest first, the routine's the oldest", async (box) => {
  const seeded = await box.seedHistory();
  assert.ok(seeded.ok, seeded.output);
  assert.match(seeded.output, /^seeded test-runs-dev, test-runs-lead, test-runs-emmanuel$/m);
  assert.deepEqual(await box.guildNames(), TESTERS.map((tester) => `test-runs-${tester}`).toSorted());
  assert.equal(await getOrgDefaultModel(box.db, "org_home"), TEST_MODEL);

  for (const tester of TESTERS) {
    const agent = await box.agentOf(tester);
    assert.equal(agent.name, `test-runs-${tester}`);
    const page = await box.send("GET", `/api/agents/${agent.id}`);
    assert.equal(page.config.model, `local/test-runs-${tester}`);
    assert.equal(page.config.browser, false);

    const runs = await box.runSummaries(agent.id);
    assert.equal(runs.length, 13);
    assert.ok(runs.every((run) => !run.generating && run.errors.length === 0));
    const created = runs.map((run) => Date.parse(run.created_at));
    assert.deepEqual(created, created.toSorted((a, b) => b - a));

    const routineRun = runs.at(-1);
    assert.ok(routineRun);
    const [routine, ...otherRoutines]: ScheduleItem[] = await box.send("GET", `/api/agents/${agent.id}/schedules`);
    assert.deepEqual(otherRoutines, []);
    assert.equal(routine?.description, "test-daily");
    assert.equal(routineRun.kind, "schedule");
    assert.equal(routineRun.schedule_id, routine?.id);
    assert.equal(routineRun.status, "completed");
    assert.equal((await box.lastExchange(routineRun.id))[1]?.content, "scripted-model: routine result test-daily-result");

    const chats = runs.slice(0, -1);
    assert.ok(chats.every((run) => run.kind === "direct"));
    assert.deepEqual(
      await Promise.all(chats.map((run) => box.lastExchange(run.id))),
      CHAT_NEWEST_FIRST.map((word) => [
        { role: "user", content: word },
        { role: "assistant", content: `scripted-model: done ${word}` },
      ]),
    );
  }
});

testOnPreview("a slow chat run is listed once, generating and then finished", async (box) => {
  const seeded = await box.seedHistory();
  assert.ok(seeded.ok, seeded.output);
  const { id: agentId } = await box.agentOf("dev");
  const before = await box.runSummaries(agentId);

  const started: RunSummaryView = await box.send("POST", `/api/agents/${agentId}/runs`, { message: "slow test-x" });
  const [working, ...others] = await box.runSummaries(agentId);
  assert.equal(working?.id, started.id);
  assert.equal(working?.generating, true);
  assert.deepEqual(others, before);

  await box.loop.generations.task(started.id);
  const [finished, ...rest] = await box.runSummaries(agentId);
  assert.equal(finished?.id, started.id);
  assert.equal(finished?.generating, false);
  assert.deepEqual(finished?.errors, []);
  assert.deepEqual(rest, before);
  assert.equal((await box.lastExchange(started.id))[1]?.content, "scripted-model: finished test-x");
});

testOnPreview("a chat run with fail records a failed native read, at once or after the slow wait, and then its reply", async (box) => {
  const seeded = await box.seedHistory();
  assert.ok(seeded.ok, seeded.output);
  const { id: agentId } = await box.agentOf("dev");

  for (const { message, waitMs } of [
    { message: "fail test-x", waitMs: 0 },
    { message: "slow fail test-x", waitMs: SLOW_MS },
  ]) {
    const sent = performance.now();
    const { id: runId }: RunSummaryView = await box.send("POST", `/api/agents/${agentId}/runs`, { message });
    await box.loop.generations.task(runId);
    assert.ok(performance.now() - sent >= waitMs, message);

    const [asked, called, result, reply, ...others] = (await box.runRows(runId)).slice(1);
    assert.equal(asked?.payload.content, message);
    const [call, ...otherCalls] = called?.payload.tool_calls ?? [];
    assert.deepEqual(otherCalls, []);
    assert.deepEqual(call?.function, {
      name: "note_get",
      arguments: '{"path":"org/org_test_missing/test-missing-test-x.md"}',
    });
    assert.equal(result?.payload.role, "tool");
    assert.equal(result.payload.tool_call_id, call?.id);
    assert.equal(result.metadata.tool_name, "note_get");
    assert.equal(result.metadata.error, "artifact is not in this organisation");
    assert.equal(reply?.payload.role, "assistant");
    assert.equal(reply.payload.content, "scripted-model: failed read test-x");
    assert.deepEqual(others, []);

    const run = (await box.runSummaries(agentId)).find(({ id }) => id === runId);
    assert.equal(run?.generating, false);
    assert.deepEqual(run?.errors, []);
  }
});

testOnPreview("a second seed fails and changes nothing", async (box) => {
  const seeded = await box.seedHistory();
  assert.ok(seeded.ok, seeded.output);
  const models = await box.send("GET", "/api/orgs/org_home/models");
  const again = await box.seedHistory(DEAD_URL);
  assert.equal(again.ok, false);
  assert.match(again.output, /already seeded: test-runs-dev, test-runs-lead, test-runs-emmanuel/);
  assert.equal((await box.guildNames()).length, TESTERS.length);
  assert.deepEqual(await box.send("GET", "/api/orgs/org_home/models"), models);
});

testOnPreview("a Local endpoint provider that is already set fails the seed, which changes nothing", async (box) => {
  await connectModelProvider(box.db, "org_home", "local", { baseURL: DEAD_URL, models: ["local/test-other"] });
  const models = await box.send("GET", "/api/orgs/org_home/models");
  const refused = await box.seedHistory();
  assert.equal(refused.ok, false);
  assert.match(
    refused.output,
    /the organisation's Local endpoint provider is already set, by another scripted-model fixture: use one such label per preview/,
  );
  assert.deepEqual(await box.guildNames(), []);
  assert.deepEqual(await box.send("GET", "/api/orgs/org_home/models"), models);
});

testOnPreview("a refused model leaves the run history out with a line in the log", async (box) => {
  const skipped = await box.seedHistory(DEAD_URL);
  assert.ok(skipped.ok, skipped.output);
  assert.match(
    skipped.output,
    /^preview: the scripted model was refused \(422: .*\), so the run history is left out$/m,
  );
  assert.deepEqual(await box.guildNames(), []);
});
