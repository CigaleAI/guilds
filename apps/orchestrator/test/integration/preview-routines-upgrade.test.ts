import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type pg from "pg";
import { writeBinding } from "../../src/access/bindings.js";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { isId, newId } from "../../src/lib/ids.js";
import { repoRoot } from "../../src/lib/paths.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { parseEditWidget } from "../../src/studio/edit-request.js";
import type { StudioEditView } from "../../src/studio/edits.js";
import { StudioService } from "../../src/studio/index.js";
import type { ToolRow } from "../../src/studio/tool-usage.js";
import { OPERATOR_ACTOR } from "../helpers/agents.js";
import { tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const FOLDER = path.join(repoRoot(import.meta.url), "scripts/preview/routines-upgrade");
const AUTH = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };

/** The ids of one tester's bundle, as scripts/preview/routines-upgrade/fixture.mjs fixes them. */
type Bundle = { guild: string; target: string; peer: string; session: string };

const bundleOf = (number: string): Bundle => ({
  guild: `guild_0000000000000TESTVPGRADE${number}`,
  target: `a_0000000000000TESTVPGRADE${number}`,
  peer: `a_000000000TESTVPGRADE${number}PEER`,
  session: `stu_0000000000000TESTVPGRADE${number}`,
});
const DEV = bundleOf("01");
const LEAD = bundleOf("02");
const EMMANUEL = bundleOf("03");
const BUNDLES = [DEV, LEAD, EMMANUEL];

type SeedRun = { ok: boolean; output: string };
type PreviewBox = Awaited<ReturnType<typeof openPreviewBox>>;

/** A box holding what scripts/preview-stack.sh seeds before its optional seeds, sent as it sends it. */
async function openPreviewBox() {
  const dbName = uniqueDbName("agent_platform_preview_routines_upgrade");
  const databaseUrl = await createIsolatedDatabase(dbName);
  const database = await connect(databaseUrl);
  const db = database.pool;
  const notes = new NotesStore(tempDir("guilds-preview-routines-upgrade-"), templatesRoot());
  const artifacts = artifactStore(db, templatesRoot());
  const scripts = agentScripts(db);
  const schedules = agentSchedules(db);
  const studio = new StudioService({
    db,
    artifacts,
    scripts,
    schedules,
    notesSystemPath: notes.systemPath(),
  });
  const app = await buildApp(database, { db, notes, artifacts, scripts, schedules, studio });

  const send = async (
    method: "GET" | "POST" | "PUT",
    url: string,
    payload?: Record<string, unknown>,
  ) => {
    const response = await app.inject({
      method,
      url,
      headers: AUTH,
      ...(payload ? { payload } : {}),
    });
    assert.ok(
      response.statusCode < 300,
      `${method} ${url}: ${response.statusCode} ${response.body}`,
    );
    return response.json();
  };
  // The route probes the provider's key over the network; the row it writes is what the seed needs.
  await connectModelProvider(db, "org_home", "deepinfra", { models: [TEST_MODEL] });
  const guild: { id: string } = await send("POST", "/api/guilds", { name: "preview" });
  await send("PUT", "/api/orgs/org_home/default-model", { model: TEST_MODEL });
  await send("POST", `/api/guilds/${guild.id}/agents`, {
    name: "preview",
    config: { model: TEST_MODEL },
    focus: "Tries the pull request this preview serves.",
  });

  /** Runs the seed as scripts/preview-stack.sh does in the orchestrator's container. */
  const seed = async (): Promise<SeedRun> => {
    const args = ["--import", "tsx", path.join(FOLDER, "seed.ts"), "org_home"];
    const env = { ...process.env, DATABASE_URL: databaseUrl };
    const cwd = path.join(repoRoot(import.meta.url), "apps/orchestrator");
    return promisify(execFile)(process.execPath, args, { cwd, env }).then(
      ({ stdout }) => ({ ok: true, output: stdout }),
      (error: Error & { stderr: string }) => ({ ok: false, output: error.stderr }),
    );
  };
  /** The one access request a bundle's session shows: its seq, the agent and tools its card names, and its answer once decided. */
  const shownRequest = async ({ session }: Bundle) => {
    const rows: Array<{
      seq: number;
      payload: { role: string; content: string };
      metadata: { edit_status?: string };
    }> = await send("GET", `/api/studio/sessions/${session}/messages`);
    const requests = rows.flatMap(({ seq, payload, metadata }) => {
      const edit = payload.role === "tool" ? parseEditWidget(payload.content)?.edit : undefined;
      return edit?.kind === "access"
        ? [
            {
              seq,
              agent: edit.target.agent_name,
              tools: edit.changes.map((change) => change.id),
              answer: metadata.edit_status,
            },
          ]
        : [];
    });
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.ok(request);
    return request;
  };
  const viewRequest = async (bundle: Bundle): Promise<StudioEditView> =>
    send("GET", `/api/studio/sessions/${bundle.session}/edits/${(await shownRequest(bundle)).seq}`);
  const apply = async (bundle: Bundle): Promise<StudioEditView> => {
    const { seq } = await shownRequest(bundle);
    return send("POST", `/api/studio/sessions/${bundle.session}/edits/${seq}`, {
      decision: "apply",
    });
  };
  /** Posts an operator's message to a session's coach and waits for its turn to end: how the session then stands, and its errors. */
  const tellCoach = async (sessionId: string, content: string) => {
    await send("POST", `/api/studio/sessions/${sessionId}/messages`, { content });
    await studio.runner.wait(sessionId);
    const session: { status: string; generation_state: string } = await send(
      "GET",
      `/api/studio/sessions/${sessionId}`,
    );
    const stored = await db.query<{ errors: Array<{ detail: string }> }>(
      "SELECT errors FROM studio_sessions WHERE id = $1",
      [sessionId],
    );
    return {
      status: session.status,
      generation: session.generation_state,
      errors: (stored.rows[0]?.errors ?? []).map((error) => error.detail),
    };
  };
  /** Carries the coach on as the web client does once a bundle's request is applied (`batchReply` in its chatModel.ts). */
  const carryOn = async (bundle: Bundle) => {
    const { agent } = await shownRequest(bundle);
    return tellCoach(bundle.session, `Applied the edit to ${agent} · access. Continue.`);
  };
  /** Opens a session on the bundle's guild whose coach runs on the connected provider; its id. */
  const openConnectedSession = async ({ guild: guildId }: Bundle): Promise<string> => {
    const session: { id: string } = await send("POST", "/api/studio/sessions", {
      mode: "optimize",
      source_guild_id: guildId,
      coach_config: { model: TEST_MODEL },
    });
    return session.id;
  };
  /** The routine deletion tool as Studio's Tools lists it, under any of its names: each name, and who is offered it. */
  const listedDeleteTool = async ({ session }: Bundle) => {
    const { tools }: { tools: ToolRow[] } = await send(
      "GET",
      `/api/studio/sessions/${session}/tools?hours=24`,
    );
    return tools
      .filter((tool) => ["routines_delete", "schedule_delete"].includes(tool.name))
      .map((tool) => ({ name: tool.name, offeredTo: [...tool.offered_to].sort() }));
  };
  const close = async () => {
    await app.close();
    await database.close();
    await dropIsolatedDatabase(dbName);
  };
  return {
    db,
    seed,
    shownRequest,
    viewRequest,
    apply,
    tellCoach,
    carryOn,
    openConnectedSession,
    listedDeleteTool,
    close,
  };
}

/**
 * The HTTP requests this process makes while `body` runs. The global fetch, which the model clients
 * call, is refused without leaving the process; a request of undici's or `node:http`'s own client
 * is recorded by the channel that announces it.
 */
async function outboundRequestsDuring(body: () => Promise<void>): Promise<string[]> {
  const requests: string[] = [];
  const record = (_message: unknown, channel: string | symbol) => {
    requests.push(String(channel));
  };
  const channels = ["undici:request:create", "http.client.request.start"];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    requests.push(input instanceof Request ? input.url : String(input));
    return new Response("{}", { status: 401 });
  };
  for (const channel of channels) subscribe(channel, record);
  try {
    await body();
  } finally {
    for (const channel of channels) unsubscribe(channel, record);
    globalThis.fetch = realFetch;
  }
  return requests;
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

/** Every agent-level binding, as the agent, the catalog id and whether it is on. */
async function agentBindings(db: pg.Pool): Promise<string[]> {
  const result = await db.query<{ line: string }>(
    `SELECT concat_ws(' ', scope_id, catalog_id, enabled::text) AS line FROM bindings WHERE scope = 'agent' ORDER BY 1`,
  );
  return result.rows.map((row) => row.line);
}

/** How many rows each table the seed writes to holds. */
async function rowCounts(db: pg.Pool): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of [
    "guilds",
    "agents",
    "bindings",
    "studio_sessions",
    "studio_messages",
    "artifacts",
    "config_changes",
  ]) {
    const result = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
    counts[table] = result.rows[0]?.n ?? 0;
  }
  return counts;
}

/** Asserts that the bundle's request is open, bound to the live access, and marks `routines_delete` alone. */
async function assertAwaitingApproval(box: PreviewBox, bundle: Bundle): Promise<void> {
  assert.deepEqual((await box.shownRequest(bundle)).tools, ["routines_delete"]);
  const view = await box.viewRequest(bundle);
  assert.equal(view.error, undefined);
  assert.deepEqual([view.status, view.stale], ["pending", false]);
  assert.deepEqual(await box.listedDeleteTool(bundle), [
    { name: "routines_delete", offeredTo: [bundle.peer] },
  ]);
}

/** Asserts that the bundle's request is applied and its agent is offered `routines_delete`. */
async function assertApplied(box: PreviewBox, bundle: Bundle): Promise<void> {
  assert.equal((await box.shownRequest(bundle)).answer, "applied");
  assert.equal((await box.viewRequest(bundle)).status, "applied");
  assert.deepEqual(await box.listedDeleteTool(bundle), [
    { name: "routines_delete", offeredTo: [bundle.peer, bundle.target].sort() },
  ]);
}

testOnPreview(
  "each tester's pre-upgrade request awaits approval and applies on its own",
  async (box) => {
    const seeded = await box.seed();
    assert.ok(seeded.ok, seeded.output);
    for (const bundle of BUNDLES) {
      assert.ok(Object.values(bundle).every((id) => isId(id)));
      await assertAwaitingApproval(box, bundle);
    }
    const peers = BUNDLES.map((bundle) => `${bundle.peer} schedule_delete true`);
    assert.deepEqual(await agentBindings(box.db), peers.toSorted());

    await box.apply(DEV);
    const dev = `${DEV.target} schedule_delete true`;
    assert.deepEqual(await agentBindings(box.db), [...peers, dev].toSorted());
    await assertApplied(box, DEV);
    await assertAwaitingApproval(box, LEAD);
    await assertAwaitingApproval(box, EMMANUEL);

    await box.apply(EMMANUEL);
    await assertAwaitingApproval(box, LEAD);
    await box.apply(LEAD);
    for (const bundle of BUNDLES) {
      await assertApplied(box, bundle);
    }
  },
);

testOnPreview("the coach's turn after an applied request calls no provider", async (box) => {
  const seeded = await box.seed();
  assert.ok(seeded.ok, seeded.output);
  const waiting = [...BUNDLES];
  for (const bundle of BUNDLES) {
    waiting.shift();
    const requests = await outboundRequestsDuring(async () => {
      await box.apply(bundle);
      assert.deepEqual(await box.carryOn(bundle), {
        status: "active",
        generation: "idle",
        errors: ["model must be {provider}/{model}"],
      });
    });
    assert.deepEqual(requests, []);
    await assertApplied(box, bundle);
    for (const other of waiting) {
      await assertAwaitingApproval(box, other);
    }
  }

  // The same message to a coach on the organisation's provider is a request the recorder sees.
  const connected = await box.openConnectedSession(DEV);
  const requests = await outboundRequestsDuring(async () => {
    await box.tellCoach(connected, "Continue.");
  });
  assert.ok(
    requests.some((url) => url.startsWith("https://api.deepinfra.com/")),
    requests.join(", "),
  );
});

testOnPreview("a second seed fails and writes nothing", async (box) => {
  const seeded = await box.seed();
  assert.ok(seeded.ok, seeded.output);
  const before = await rowCounts(box.db);
  const again = await box.seed();
  assert.equal(again.ok, false);
  assert.match(
    again.output,
    /test-upgrade-dev is already seeded: guild_0000000000000TESTVPGRADE01/,
  );
  assert.deepEqual(await rowCounts(box.db), before);
});

testOnPreview(
  "the seed refuses an organisation whose access the requests do not bind, and writes nothing",
  async (box) => {
    const key = {
      catalogKind: "native_tool",
      catalogId: "wake_after",
      scope: "org",
      scopeId: "org_home",
    } as const;
    await writeBinding(
      box.db,
      { bindingId: newId("bind"), ...key, enabled: false, connectionId: null },
      new Date(),
      OPERATOR_ACTOR,
    );
    const before = await rowCounts(box.db);
    const refused = await box.seed();
    assert.equal(refused.ok, false);
    assert.match(refused.output, /the recorded request of test-upgrade-dev is stale/);
    assert.match(refused.output, /^- wake_after: off$/m);
    assert.deepEqual(await rowCounts(box.db), before);
  },
);

test("the recorded requests name the tool as the build before the rename did", () => {
  const recorded: Record<
    string,
    { args: { native_tools: Record<string, string> }; widget: Record<string, unknown> }
  > = JSON.parse(readFileSync(path.join(FOLDER, "proposals.json"), "utf8"));
  assert.deepEqual(Object.keys(recorded), ["dev", "lead", "emmanuel"]);
  for (const { args, widget } of Object.values(recorded)) {
    assert.deepEqual(args.native_tools, { schedule_delete: "on" });
    const edit = parseEditWidget(JSON.stringify(widget))?.edit;
    assert.ok(edit?.kind === "access");
    assert.deepEqual(
      edit.changes.map((change) => change.id),
      ["schedule_delete"],
    );
  }
});
