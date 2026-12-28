import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { text } from "node:stream/consumers";
import { after, before, test } from "node:test";
import { buildApp } from "../../src/app.js";
import type { Database } from "../../src/db/client.js";
import { orchestratorRoot } from "../../src/lib/paths.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { CALL_TOOL_TIMEOUT_MS } from "../../src/mcp/session.js";
import { proxyFetch } from "../../src/net/http.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { STALE_MCP_FOLDER, startStaleMcp, type StaleMcp } from "../helpers/stale-mcp.js";

const SECRET = "stale_integration";
const TESTERS = ["dev", "lead", "emmanuel"];

const dbName = uniqueDbName("agent_platform_preview_stale_mcp");
let databaseUrl: string;
let database: Database;
let stale: StaleMcp;
let app: Awaited<ReturnType<typeof buildApp>>;
/** The authorization of each `tools/list` the orchestrator sent. */
const listings: string[] = [];

before(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  databaseUrl = await createIsolatedDatabase(dbName);
  database = await connect(databaseUrl);
  stale = await startStaleMcp(SECRET);
  const db = database.pool;
  const notes = new NotesStore(tempDir("guilds-preview-stale-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const mcp = mcpPool(db);
  // The connector listens on this machine, which the pool's own fetch refuses.
  const send = proxyFetch("", CALL_TOOL_TIMEOUT_MS);
  mcp.endpointFetch = (url, init) => {
    if (String(init?.body).includes('"tools/list"')) {
      listings.push(new Headers(init?.headers).get("authorization") ?? "");
    }
    return send(url, init);
  };
  app = await buildApp(database, { db, notes, scripts: agentScripts(db), schedules: agentSchedules(db), mcp });
  await seedPreview();
});

after(async () => {
  await app.close();
  await stale.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

/** Runs the seed as the preview does, and answers what it prints on stderr. */
async function seedPreview(): Promise<string> {
  const seed = spawn(
    process.execPath,
    ["--import", "tsx", path.join(STALE_MCP_FOLDER, "seed.ts"), stale.url],
    {
      cwd: orchestratorRoot(import.meta.url),
      env: { ...process.env, DATABASE_URL: databaseUrl, SECRETS_MASTER_KEY: HEX_MASTER_KEY },
      stdio: ["pipe", "ignore", "pipe"],
    },
  );
  seed.stdin.end(`${SECRET}\n`);
  const [printed, [code]] = await Promise.all([text(seed.stderr), once(seed, "close")]);
  assert.equal(code, 0, printed);
  return printed;
}

function read(tester: string, url: string) {
  return app.inject({ method: "GET", url, headers: { "X-Guilds-User": `user_teststale${tester}` } });
}

type Card = { slug: string; tools: Array<{ remote_name: string; enabled: boolean }> };

/** The body of an agent's page as the tester's user reads it, and each tool of the stale connector with whether it is on. */
async function readAgentPage(tester: string, agentId = `a_teststale${tester}`) {
  const page = await read(tester, `/api/agents/${agentId}`);
  assert.equal(page.statusCode, 200, page.body);
  const cards: Card[] = page.json().access.mcp;
  const card = cards.find((item) => item.slug === `test_stale_${tester}`);
  return { body: page.body, tools: (card?.tools ?? []).map((tool) => [tool.remote_name, tool.enabled]) };
}

/** How many rows each table the seed writes holds. */
async function countSeededRows(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of ["users", "orgs", "guilds", "agents", "connectors", "mcp_connections", "mcp_tools", "bindings", "org_model_providers"]) {
    const { rows } = await database.pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`);
    counts[table] = rows[0]!.count;
  }
  return counts;
}

const REFRESHED = [["test_kept", true], ["test_new", false]];

test("each_bundle_starts_with_a_stale_listing_and_no_refresh", { timeout: 60_000 }, async () => {
  assert.deepEqual(listings, []);
  for (const tester of TESTERS) {
    const { rows } = await database.pool.query<{ remote_name: string; stale: boolean }>(
      `SELECT t.remote_name, t.listed_at < now() - interval '1 day' AS stale
       FROM mcp_tools t JOIN mcp_connections c ON c.id = t.connection_id
       WHERE c.owner_scope = 'guild' AND c.owner_id = $1 ORDER BY t.remote_name`,
      [`guild_teststale${tester}`],
    );
    assert.deepEqual(rows, [{ remote_name: "test_kept", stale: true }, { remote_name: "test_removed", stale: true }]);
  }
});

for (const tester of TESTERS) {
  test(`the_first_page_of_${tester}_refreshes_once_and_a_reload_keeps_the_selected_tool`, { timeout: 60_000 }, async () => {
    listings.length = 0;
    const first = await readAgentPage(tester);
    assert.deepEqual(first.tools, REFRESHED);
    assert.doesNotMatch(first.body, /test_removed|test_private_/);
    assert.deepEqual(listings, [`Bearer ${SECRET}.${tester}`]);

    const reloaded = await readAgentPage(tester);
    assert.deepEqual(reloaded.tools, REFRESHED);
    assert.doesNotMatch(reloaded.body, /test_removed|test_private_/);
    assert.equal(listings.length, 1);
  });

  test(`the_private_login_of_${tester}_shows_on_its_own_agent`, { timeout: 60_000 }, async () => {
    const { tools } = await readAgentPage(tester, `a_teststalepeer${tester}`);
    assert.deepEqual(tools, [[`test_private_${tester}_files`, true], [`test_private_${tester}_notes`, true]]);
  });

  test(`the_user_of_${tester}_sees_no_other_bundle`, { timeout: 60_000 }, async () => {
    const guilds = await read(tester, "/api/guilds");
    assert.deepEqual(guilds.json().map((guild: { name: string }) => guild.name), [`test-stale-${tester}`]);
    const { body } = await readAgentPage(tester);
    for (const other of TESTERS.filter((name) => name !== tester)) {
      assert.ok(!body.includes(`test_stale_${other}`));
      for (const url of [`/api/agents/a_teststale${other}`, `/api/guilds/guild_teststale${other}/access`]) {
        assert.equal((await read(tester, url)).statusCode, 404, url);
      }
    }
  });
}

test("seeding_again_adds_nothing_and_starts_each_bundle_over", { timeout: 60_000 }, async () => {
  const printed = await seedPreview();
  const seeded = await countSeededRows();
  assert.equal(await seedPreview(), printed);
  assert.deepEqual(await countSeededRows(), seeded);
  assert.doesNotMatch(printed, new RegExp(SECRET));
  listings.length = 0;
  for (const tester of TESTERS) {
    assert.match(printed, new RegExp(`${tester}: user user_teststale${tester}, guild guild_teststale${tester}, agent a_teststale${tester}`));
    assert.deepEqual((await readAgentPage(tester)).tools, REFRESHED);
  }
  assert.equal(listings.length, TESTERS.length);
});
