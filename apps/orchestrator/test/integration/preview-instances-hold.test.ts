import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { getOrgDefaultModel } from "../../src/db/orgs.js";
import { generationLoop } from "../../src/generation/index.js";
import { sleep } from "../../src/lib/event.js";
import { orchestratorRoot } from "../../src/lib/paths.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { openPolicy } from "../../src/policy/index.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { INSTANCES_HOLD_FOLDER, startHoldingModel } from "../helpers/instances-hold.js";
import { ExportSandboxes } from "../helpers/live.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const TESTERS = ["dev", "lead", "emmanuel"];
/** An endpoint where nothing listens. */
const DEAD_URL = "http://127.0.0.1:9/v1";
/** How long a group delivery that must not start is given to start. */
const SETTLE_MS = 300;

type SeedRun = { ok: boolean; output: string };
type NamedRow = { id: string; name: string };
/** A run, as the API lists it. */
type RunItem = { id: string; kind: string; instance_ordinal: number; generating: boolean };
/** A message of a run, as the API lists it. */
type RunRow = { payload: { role: string; content: string } };
/** A message of the group chat, as the API lists it. */
type PostRow = { author_name: string; content: string };
type PreviewBox = Awaited<ReturnType<typeof openPreviewBox>>;

/** An orchestrator serving on this machine, with the preview's limit of two instances an agent, and the holding model. */
async function openPreviewBox() {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const dbName = uniqueDbName("agent_platform_preview_instances_hold");
  const databaseUrl = await createIsolatedDatabase(dbName);
  const database = await connect(databaseUrl);
  const db = database.pool;
  const model = await startHoldingModel();
  const notes = new NotesStore(tempDir("guilds-preview-instances-hold-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const artifacts = artifactStore(db, templatesRoot());
  const workspaceRoot = tempDir("guilds-preview-instances-hold-ws-");
  const mcp = mcpPool(db);
  const policy = openPolicy(2);
  const loop = generationLoop(db, {
    mcp,
    notes,
    artifacts,
    workspaceRoot,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: new ExportSandboxes(workspaceRoot),
    policy,
  });
  const app = await buildApp(database, {
    db,
    notes,
    artifacts,
    mcp,
    scripts: agentScripts(db),
    schedules: agentSchedules(db),
    generation: loop,
    policy,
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
  const seedHold = async (modelUrl = model.url): Promise<SeedRun> =>
    promisify(execFile)(
      process.execPath,
      ["--import", "tsx", path.join(INSTANCES_HOLD_FOLDER, "seed.ts"), "org_home", modelUrl],
      { cwd: orchestratorRoot(import.meta.url), env: { ...process.env, DATABASE_URL: databaseUrl, PORT: port } },
    ).then(
      ({ stdout }) => ({ ok: true, output: stdout }),
      (error: Error & { stderr: string }) => ({ ok: false, output: error.stderr }),
    );
  const guildNames = async (): Promise<string[]> =>
    (await send("GET", "/api/guilds")).map((guild: NamedRow) => guild.name).toSorted();
  /** The id of a tester's guild, and its agents' ids by name. */
  const bundleOf = async (tester: string) => {
    const guilds: NamedRow[] = await send("GET", "/api/guilds");
    const guildId = String(guilds.find(({ name }) => name === `test-inst-${tester}`)?.id);
    const agents: NamedRow[] = await send("GET", `/api/guilds/${guildId}/agents`);
    return { guildId, agentIds: new Map(agents.map(({ id, name }) => [name, id])) };
  };
  /** Sends the first message of a new session, as the Chat tab does with no instance picked. */
  const startSession = (agentId: string, message: string): Promise<RunItem> =>
    send("POST", `/api/agents/${agentId}/runs`, { message });
  /** The text a run ended on, once it no longer generates. */
  const finalText = async (runId: string): Promise<string> => {
    await loop.generations.task(runId);
    const { errors }: { errors: unknown[] } = await send("GET", `/api/runs/${runId}`);
    assert.deepEqual(errors, []);
    const rows: RunRow[] = await send("GET", `/api/runs/${runId}/messages`);
    return rows.at(-1)?.payload.content ?? "";
  };
  const groupRuns = async (agentId: string): Promise<RunItem[]> =>
    (await send("GET", `/api/agents/${agentId}/runs`)).filter((run: RunItem) => run.kind === "group");
  const agentPosts = async (guildId: string, agentName: string): Promise<string[]> => {
    const posts: PostRow[] = await send("GET", `/api/guilds/${guildId}/group-chat/messages`);
    return posts.filter((post) => post.author_name === agentName).map((post) => post.content);
  };
  const close = async () => {
    await loop.close();
    await app.close();
    await model.close();
    await database.close();
    await dropIsolatedDatabase(dbName);
  };
  return { db, loop, send, seedHold, guildNames, bundleOf, startSession, finalText, groupRuns, agentPosts, close };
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

async function waitUntil(what: string, holds: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (await holds()) return;
    await sleep(25);
  }
  assert.fail(`timed out waiting until ${what}`);
}

testOnPreview("each tester gets an agent with two instances and one that releases, on a model of their own", async (box) => {
  const seeded = await box.seedHold();
  assert.ok(seeded.ok, seeded.output);
  assert.match(seeded.output, /^seeded test-inst-dev, test-inst-lead, test-inst-emmanuel$/m);
  assert.deepEqual(await box.guildNames(), TESTERS.map((tester) => `test-inst-${tester}`).toSorted());
  assert.equal(await getOrgDefaultModel(box.db, "org_home"), TEST_MODEL);
  for (const tester of TESTERS) {
    const { agentIds } = await box.bundleOf(tester);
    assert.deepEqual([...agentIds.keys()].toSorted(), [`test-free-${tester}`, `test-inst-${tester}`]);
    for (const [name, ordinals] of [[`test-inst-${tester}`, [1, 2]], [`test-free-${tester}`, [1]]] as const) {
      const page = await box.send("GET", `/api/agents/${agentIds.get(name)}`);
      assert.equal(page.config.model, `local/test-hold-${tester}`);
      const tools: Array<{ name: string; enabled: boolean }> = page.access.tools;
      assert.equal(tools.find((tool) => tool.name === "group_post")?.enabled, true);
      const { instances }: { instances: Array<{ ordinal: number; state: string }> } = await box.send(
        "GET",
        `/api/agents/${agentIds.get(name)}/instances`,
      );
      assert.deepEqual(instances.map(({ ordinal, state }) => [ordinal, state]), ordinals.map((ordinal) => [ordinal, "ready"]));
    }
  }
});

testOnPreview("with both instances held, two mentions wait and one group run on the released one reads both", async (box) => {
  const seeded = await box.seedHold();
  assert.ok(seeded.ok, seeded.output);
  const { guildId, agentIds } = await box.bundleOf("dev");
  const held = String(agentIds.get("test-inst-dev"));
  const releasing = String(agentIds.get("test-free-dev"));

  const first = await box.startSession(held, "hold test-a");
  const second = await box.startSession(held, "hold test-b");
  assert.deepEqual([first.instance_ordinal, second.instance_ordinal], [1, 2]);

  for (const word of ["test-ping-1", "test-ping-2"]) {
    await box.send("POST", `/api/guilds/${guildId}/group-chat/messages`, { content: `@test-inst-dev ${word}` });
  }
  await sleep(SETTLE_MS);
  assert.deepEqual(await box.groupRuns(held), []);

  const release = await box.startSession(releasing, "release test-b");
  assert.equal(await box.finalText(release.id), "scripted-model: released test-b (1 held)");
  assert.equal(await box.finalText(second.id), "scripted-model: released test-b");

  await waitUntil("the group run ends", async () => {
    const runs = await box.groupRuns(held);
    return runs.length > 0 && runs.every((run) => !run.generating);
  });
  await sleep(SETTLE_MS);
  const [groupRun, ...others] = await box.groupRuns(held);
  assert.deepEqual(others, []);
  assert.equal(groupRun?.instance_ordinal, 2);
  assert.match(await box.finalText(String(groupRun?.id)), /^scripted-model: the tool returned: posted id=/);
  assert.deepEqual(await box.agentPosts(guildId, "test-inst-dev"), ["scripted-model: read test-ping-1, test-ping-2"]);
  assert.ok(box.loop.generations.isGenerating(first.id), "instance #1 still works");

  const last = await box.startSession(releasing, "release test-a");
  assert.equal(await box.finalText(last.id), "scripted-model: released test-a (1 held)");
  assert.equal(await box.finalText(first.id), "scripted-model: released test-a");
});

testOnPreview("with #1 held and #2 free, each mention gets a group run on #2 that reads it alone", async (box) => {
  const seeded = await box.seedHold();
  assert.ok(seeded.ok, seeded.output);
  const { guildId, agentIds } = await box.bundleOf("lead");
  const held = String(agentIds.get("test-inst-lead"));
  const direct = await box.startSession(held, "hold test-a");
  assert.equal(direct.instance_ordinal, 1);
  for (const [index, word] of ["test-ping-3", "test-ping-4"].entries()) {
    await box.send("POST", `/api/guilds/${guildId}/group-chat/messages`, { content: `@test-inst-lead ${word}` });
    await waitUntil(`${word} is read`, async () => {
      const runs = await box.groupRuns(held);
      return runs.length === index + 1 && runs.every((run) => !run.generating);
    });
  }
  assert.deepEqual((await box.groupRuns(held)).map((run) => run.instance_ordinal), [2, 2]);
  assert.deepEqual(await box.agentPosts(guildId, "test-inst-lead"), [
    "scripted-model: read test-ping-3",
    "scripted-model: read test-ping-4",
  ]);
  assert.ok(box.loop.generations.isGenerating(direct.id), "instance #1 still works");

  await box.startSession(String(agentIds.get("test-free-lead")), "release test-a");
  assert.equal(await box.finalText(direct.id), "scripted-model: released test-a");
});

testOnPreview("a second seed fails and changes nothing", async (box) => {
  const seeded = await box.seedHold();
  assert.ok(seeded.ok, seeded.output);
  const models = await box.send("GET", "/api/orgs/org_home/models");
  const again = await box.seedHold(DEAD_URL);
  assert.equal(again.ok, false);
  assert.match(again.output, /already seeded: test-inst-dev, test-inst-lead, test-inst-emmanuel/);
  assert.equal((await box.guildNames()).length, TESTERS.length);
  assert.deepEqual(await box.send("GET", "/api/orgs/org_home/models"), models);
});

testOnPreview("a refused model leaves the fixture out with a line in the log", async (box) => {
  const skipped = await box.seedHold(DEAD_URL);
  assert.ok(skipped.ok, skipped.output);
  assert.match(
    skipped.output,
    /^preview: the scripted model was refused \(422: .*\), so the held instances are left out$/m,
  );
  assert.deepEqual(await box.guildNames(), []);
});
