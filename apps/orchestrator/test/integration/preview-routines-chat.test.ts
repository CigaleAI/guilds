import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { getOrgDefaultModel } from "../../src/db/orgs.js";
import { generationLoop } from "../../src/generation/index.js";
import { orchestratorRoot, repoRoot } from "../../src/lib/paths.js";
import { MODELS_DEV_URL } from "../../src/llm/models-dev.js";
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
import { ROUTINES_CHAT_FOLDER, startScriptedModel } from "../helpers/routines-chat.js";

const TESTERS = ["dev", "lead", "emmanuel"];
const TOOLS = ["routines_create_cron", "routines_list", "routines_delete"];
const UPGRADE_SEED = path.join(repoRoot(import.meta.url), "scripts/preview/routines-upgrade/seed.ts");
/** An endpoint where nothing listens. */
const DEAD_URL = "http://127.0.0.1:9/v1";

/** A message of a chat, as the API lists it. */
type ChatRow = { payload: { content: string; tool_calls?: Array<{ function: { name: string } }> } };
type SeedRun = { ok: boolean; output: string };
type PreviewBox = Awaited<ReturnType<typeof openPreviewBox>>;

/** An orchestrator serving on this machine what scripts/preview-stack.sh seeds before its optional seeds, and the scripted model. */
async function openPreviewBox() {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const dbName = uniqueDbName("agent_platform_preview_routines_chat");
  const databaseUrl = await createIsolatedDatabase(dbName);
  const database = await connect(databaseUrl);
  const db = database.pool;
  const model = await startScriptedModel();
  const notes = new NotesStore(tempDir("guilds-preview-routines-chat-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const artifacts = artifactStore(db, templatesRoot());
  const workspaceRoot = tempDir("guilds-preview-routines-chat-ws-");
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

  /** Runs a seed as scripts/preview-stack.sh does in the orchestrator's container. */
  const runSeed = async (file: string, ...args: string[]): Promise<SeedRun> =>
    promisify(execFile)(process.execPath, ["--import", "tsx", file, "org_home", ...args], {
      cwd: orchestratorRoot(import.meta.url),
      env: { ...process.env, DATABASE_URL: databaseUrl, PORT: port },
    }).then(
      ({ stdout }) => ({ ok: true, output: stdout }),
      (error: Error & { stderr: string }) => ({ ok: false, output: error.stderr }),
    );
  const seedChat = (modelUrl = model.url) => runSeed(path.join(ROUTINES_CHAT_FOLDER, "seed.ts"), modelUrl);
  const guildNames = async (): Promise<string[]> =>
    (await send("GET", "/api/guilds")).map((guild: { name: string }) => guild.name).toSorted();
  /** The id of the only agent of a tester's guild. */
  const agentOf = async (tester: string): Promise<string> => {
    const guilds: Array<{ id: string; name: string }> = await send("GET", "/api/guilds");
    const guild = guilds.find(({ name }) => name === `test-chat-${tester}`);
    const agents: Array<{ id: string; name: string }> = await send("GET", `/api/guilds/${guild?.id}/agents`);
    assert.deepEqual(agents.map(({ name }) => name), [`test-chat-${tester}`]);
    return String(agents[0]?.id);
  };
  /** The routines a tester's Routine tab lists. */
  const routinesOf = async (tester: string): Promise<ScheduleItem[]> =>
    send("GET", `/api/agents/${await agentOf(tester)}/schedules`);
  const routineNames = async (tester: string): Promise<string[]> =>
    (await routinesOf(tester)).map(({ description }) => description).toSorted();
  /**
   * Opens a chat with the tester's agent as the Chat tab does. Each message it is given goes to that
   * one chat; it answers with the tools the agent called for it and the text it ended on.
   */
  const openChat = async (tester: string) => {
    const run: { id: string } = await send("POST", `/api/agents/${await agentOf(tester)}/runs`, {});
    let read = 0;
    return async (content: string) => {
      await send("POST", `/api/runs/${run.id}/messages`, { content });
      await loop.generations.task(run.id);
      const { errors }: { errors: unknown[] } = await send("GET", `/api/runs/${run.id}`);
      assert.deepEqual(errors, []);
      const messages: ChatRow[] = await send("GET", `/api/runs/${run.id}/messages`);
      const added = messages.slice(read);
      read = messages.length;
      return {
        calls: added.flatMap(({ payload }) => (payload.tool_calls ?? []).map((call) => call.function.name)),
        text: added.at(-1)?.payload.content ?? "",
      };
    };
  };
  const close = async () => {
    await loop.close();
    await app.close();
    await model.close();
    await database.close();
    await dropIsolatedDatabase(dbName);
  };
  return { db, model, runSeed, seedChat, send, guildNames, agentOf, routinesOf, routineNames, openChat, close };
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

const UndiciRequest = Type.Object({ request: Type.Object({ origin: Type.String() }) });

/** The origins this process sends HTTP requests to while `body` runs, by fetch or by `node:http`. */
async function originsDuring(body: () => Promise<void>): Promise<Set<string>> {
  const origins = new Set<string>();
  const record = (message: unknown, channel: string | symbol) => {
    origins.add(Value.Check(UndiciRequest, message) ? message.request.origin : String(channel));
  };
  const channels = ["undici:request:create", "http.client.request.start"];
  for (const channel of channels) subscribe(channel, record);
  try {
    await body();
  } finally {
    for (const channel of channels) unsubscribe(channel, record);
  }
  return origins;
}

testOnPreview("each tester gets an agent with the routine tools on and one routine, and the default model stays", async (box) => {
  const seeded = await box.seedChat();
  assert.ok(seeded.ok, seeded.output);
  assert.match(seeded.output, /^seeded test-chat-dev, test-chat-lead, test-chat-emmanuel$/m);
  assert.deepEqual(await box.guildNames(), TESTERS.map((tester) => `test-chat-${tester}`).toSorted());
  assert.equal(await getOrgDefaultModel(box.db, "org_home"), TEST_MODEL);
  for (const tester of TESTERS) {
    const page = await box.send("GET", `/api/agents/${await box.agentOf(tester)}`);
    assert.equal(page.config.model, "local/test-scripted");
    const tools: Array<{ name: string; enabled: boolean; source_scope: string }> = page.access.tools;
    for (const name of TOOLS) {
      const tool = tools.find((item) => item.name === name);
      assert.deepEqual([tool?.enabled, tool?.source_scope], [true, "agent"], name);
    }
    const [kept, ...others] = await box.routinesOf(tester);
    assert.equal(kept?.description, `test-keep-${tester}`);
    assert.deepEqual(others, []);
    assert.ok(Date.parse(kept?.next_run_at ?? "") - Date.now() > 100 * 24 * 60 * 60 * 1000);
  }
});

testOnPreview("a chat creates then deletes test-hourly and leaves every other routine", async (box) => {
  const seeded = await box.seedChat();
  assert.ok(seeded.ok, seeded.output);
  const origins = await originsDuring(async () => {
    const say = await box.openChat("dev");
    const created = await say("create test-hourly every hour UTC");
    assert.deepEqual(created.calls, ["routines_create_cron"]);
    assert.match(created.text, /^scripted-model: the tool returned: created sch_/);
    assert.deepEqual(await box.routineNames("dev"), ["test-hourly", "test-keep-dev"]);
    const hourly = (await box.routinesOf("dev")).find(({ description }) => description === "test-hourly");
    assert.equal(hourly?.cron, "0 * * * *");
    assert.equal(hourly?.agent_id, await box.agentOf("dev"));

    const deleted = await say("delete test-hourly");
    assert.deepEqual(deleted.calls, ["routines_list", "routines_delete"]);
    assert.match(deleted.text, /^scripted-model: the tool returned: deleted sch_/);
    for (const tester of TESTERS) {
      assert.deepEqual(await box.routineNames(tester), [`test-keep-${tester}`]);
    }

    const missing = await say("delete test-hourly");
    assert.deepEqual(missing.calls, ["routines_list"]);
    assert.match(missing.text, /no routine is named test-hourly/);
  });
  // The product refreshes its public model catalog at a model call unless MODELS_DEV_URL is empty.
  origins.delete(new URL(MODELS_DEV_URL).origin);
  assert.deepEqual([...origins], [new URL(box.model.url).origin]);
});

testOnPreview("a second seed fails and changes nothing", async (box) => {
  const seeded = await box.seedChat();
  assert.ok(seeded.ok, seeded.output);
  const models = await box.send("GET", "/api/orgs/org_home/models");
  const again = await box.seedChat(DEAD_URL);
  assert.equal(again.ok, false);
  assert.match(again.output, /already seeded: test-chat-dev, test-chat-lead, test-chat-emmanuel/);
  assert.equal((await box.guildNames()).length, TESTERS.length);
  assert.deepEqual(await box.send("GET", "/api/orgs/org_home/models"), models);
  for (const tester of TESTERS) {
    assert.deepEqual(await box.routineNames(tester), [`test-keep-${tester}`]);
  }
});

testOnPreview("a refused model leaves the fixture out with a line in the log", async (box) => {
  const skipped = await box.seedChat(DEAD_URL);
  assert.ok(skipped.ok, skipped.output);
  assert.match(skipped.output, /^preview: the scripted model was refused \(422: .*\), so the routines chat is left out$/m);
  assert.deepEqual(await box.guildNames(), []);
});

testOnPreview("the routines upgrade seeds beside the routines chat, its requests still bound", async (box) => {
  const chat = await box.seedChat();
  assert.ok(chat.ok, chat.output);
  const upgrade = await box.runSeed(UPGRADE_SEED);
  assert.ok(upgrade.ok, upgrade.output);
});
