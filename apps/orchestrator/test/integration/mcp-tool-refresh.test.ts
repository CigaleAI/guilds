import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type pg from "pg";
import { buildApp } from "../../src/app.js";
import { getMcpServerBySlug } from "../../src/connectors/servers.js";
import { insertToolOffBindingsIfAbsent } from "../../src/db/bindings.js";
import type { Database } from "../../src/db/client.js";
import { RowMissing } from "../../src/db/errors.js";
import {
  connectMcp,
  expireMcpTools,
  listMcpTools,
  storeMcpToolListing,
  type McpConnectionRow,
  type NewMcpTool,
} from "../../src/db/mcp.js";
import { insertOrg } from "../../src/db/orgs.js";
import { insertUser } from "../../src/db/users.js";
import { isId } from "../../src/lib/ids.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const LISTED_AT = new Date("2026-11-02T08:00:00.000Z");
const RELISTED_AT = new Date("2026-11-02T09:00:00.000Z");
const TOOL_INSERT = /^\s*INSERT INTO mcp_tools/;
const BINDING_INSERT = /^\s*INSERT INTO bindings/;
const BINDING_CHECK = /^\s*SELECT .*\bNOT EXISTS \(\s*SELECT 1 FROM bindings/s;
const TOOL_DELETE = /^\s*DELETE FROM mcp_tools/;

const dbName = uniqueDbName("agent_platform_mcp_tool_refresh");
let database: Database;

before(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  database = await connect(await createIsolatedDatabase(dbName));
});

after(async () => {
  await database.close();
  await dropIsolatedDatabase(dbName);
});

/** `target`, and every client it lends, with the text of each statement it runs added to `statements`. */
function recordStatements<T extends pg.Pool | pg.PoolClient>(target: T, statements: string[]): T {
  return new Proxy(target, {
    get(real, key) {
      if (key === "connect" && !("release" in real)) {
        return async () => recordStatements(await (real as pg.Pool).connect(), statements);
      }
      const value: unknown = Reflect.get(real, key);
      if (typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]) => {
        if (key === "query") {
          statements.push(String(args[0]));
        }
        return Reflect.apply(value, real, args);
      };
    },
  });
}

function matching(statements: string[], pattern: RegExp): number {
  return statements.filter((text) => pattern.test(text)).length;
}

/** A connected Notion login of a new organisation, `owner`. */
async function notionLogin(owner: string): Promise<McpConnectionRow> {
  await insertOrg(database.pool, { orgId: owner, name: owner, slug: owner.replaceAll("_", "-"), userId: "user_operator" }, new Date());
  return connectNotion(owner);
}

async function connectNotion(owner: string): Promise<McpConnectionRow> {
  const server = (await getMcpServerBySlug(database.pool, "notion"))!;
  return connectMcp(
    database.pool,
    {
      connectionId: `conn_${owner}`,
      bindingId: `bind_${owner}`,
      serverId: server.id,
      ownerScope: "org",
      ownerId: owner,
      ciphertext: Buffer.from([1]),
      nonce: Buffer.from([2]),
      status: "connected",
      accountHint: owner,
    },
    new Date(),
  );
}

/** `count` tools in the order a login's stored listing is read, their hints true, false, null, and absent in turn. */
function tools(count: number): NewMcpTool[] {
  const hints = [
    { read_only_hint: true, destructive_hint: false },
    { read_only_hint: false, destructive_hint: true },
    { read_only_hint: null, destructive_hint: null },
    {},
  ];
  return Array.from({ length: count }, (_, index) => {
    const name = `tool-${String(index).padStart(4, "0")}`;
    return {
      remote_name: name,
      namespaced_name: `notion_${name}`,
      description: `Does "${name}" $1, it's (fine)`,
      input_schema: { type: "object", properties: { [`field_${index}`]: { type: "string", enum: ["a", "é"] } }, required: [] },
      ...hints[index % hints.length],
    };
  });
}

for (const [count, inserts] of [[100, 1], [200, 1], [201, 2], [401, 3]] as const) {
  test(`stores_${count}_tools_in_${inserts}_inserts_and_reads_them_back_as_listed`, { timeout: 60_000 }, async () => {
    const login = await notionLogin(`org_count_${count}`);
    const listed = tools(count);
    const statements: string[] = [];
    await storeMcpToolListing(recordStatements(database.pool, statements), login.id, { tools: listed, startOff: null }, LISTED_AT);
    assert.equal(matching(statements, TOOL_INSERT), inserts);
    assert.equal(matching(statements, TOOL_DELETE), 1);

    const rows = await listMcpTools(database.pool, login.id);
    assert.equal(new Set(rows.map((row) => row.id)).size, count);
    assert.ok(rows.every((row) => isId(row.id, "tool")));
    assert.deepEqual(
      rows.map(({ id: _id, listed_at, ...row }) => ({ ...row, listed_at: Date.parse(listed_at) })),
      listed.map((tool) => ({
        ...tool,
        connection_id: login.id,
        mcp_server_id: login.mcp_server_id,
        read_only_hint: tool.read_only_hint ?? null,
        destructive_hint: tool.destructive_hint ?? null,
        listed_at: LISTED_AT.getTime(),
      })),
    );
  });
}

test("an_empty_listing_deletes_the_logins_tools_and_no_other_logins", { timeout: 60_000 }, async () => {
  const emptied = await notionLogin("org_emptied");
  const kept = await notionLogin("org_kept");
  await storeMcpToolListing(database.pool, emptied.id, { tools: tools(3), startOff: null }, LISTED_AT);
  await storeMcpToolListing(database.pool, kept.id, { tools: tools(3), startOff: null }, LISTED_AT);
  const before = await listMcpTools(database.pool, kept.id);
  const statements: string[] = [];
  await storeMcpToolListing(recordStatements(database.pool, statements), emptied.id, { tools: [], startOff: null }, RELISTED_AT);
  assert.equal(matching(statements, TOOL_INSERT), 0);
  assert.deepEqual(await listMcpTools(database.pool, emptied.id), []);
  assert.deepEqual(await listMcpTools(database.pool, kept.id), before);
});

test("a_listing_whose_last_insert_fails_leaves_the_previous_listing_whole", { timeout: 60_000 }, async () => {
  const login = await notionLogin("org_rollback");
  await storeMcpToolListing(database.pool, login.id, { tools: tools(5), startOff: null }, LISTED_AT);
  const before = await listMcpTools(database.pool, login.id);
  const listed = tools(201);
  const repeated = [...listed.slice(0, 200), { ...listed[200]!, namespaced_name: listed[0]!.namespaced_name }];
  const statements: string[] = [];
  await assert.rejects(
    storeMcpToolListing(recordStatements(database.pool, statements), login.id, { tools: repeated, startOff: null }, RELISTED_AT),
    /mcp_tools_connection_id_namespaced_name_key/,
  );
  assert.equal(matching(statements, TOOL_INSERT), 2);
  assert.deepEqual(await listMcpTools(database.pool, login.id), before);
});

test("a_listing_for_a_missing_login_raises_row_missing_and_deletes_nothing", { timeout: 60_000 }, async () => {
  const login = await notionLogin("org_bystander");
  await storeMcpToolListing(database.pool, login.id, { tools: tools(2), startOff: null }, LISTED_AT);
  const startOff = { owner: { scope: "org", scopeId: login.owner_id }, namespacedNames: ["missing_tool"] };
  const statements: string[] = [];
  await assert.rejects(
    storeMcpToolListing(recordStatements(database.pool, statements), "conn_missing", { tools: tools(2), startOff }, RELISTED_AT),
    RowMissing,
  );
  assert.equal(matching(statements, TOOL_DELETE), 0);
  assert.equal((await listMcpTools(database.pool, login.id)).length, 2);
  assert.deepEqual(await toolBindings("missing_"), []);
});

/** Every column of the bindings of the tools whose name starts with `prefix`, by name. */
async function toolBindings(prefix: string): Promise<Array<Record<string, unknown>>> {
  const result = await database.pool.query<Record<string, unknown>>(
    "SELECT * FROM bindings WHERE catalog_kind = 'mcp_tool' AND starts_with(catalog_id, $1) ORDER BY catalog_id",
    [prefix],
  );
  return result.rows;
}

test("off_bindings_are_written_for_unbound_tools_alone_in_one_insert_and_one_check", { timeout: 60_000 }, async () => {
  const owner = { scope: "org", scopeId: (await notionLogin("org_off")).owner_id };
  await database.pool.query(
    `INSERT INTO bindings (id, catalog_kind, catalog_id, scope, scope_id, org_id, enabled, created_at, updated_at)
     VALUES ('bind_on', 'mcp_tool', 'off_b', 'org', 'org_off', 'org_off', TRUE, $1, $1)`,
    [LISTED_AT.toISOString()],
  );
  const [on] = await toolBindings("off_");
  const statements: string[] = [];
  await insertToolOffBindingsIfAbsent(recordStatements(database.pool, statements), owner, ["off_a", "off_b", "off_c"], LISTED_AT);
  assert.equal(statements.length, 2);
  assert.equal(matching(statements, BINDING_INSERT), 1);
  assert.equal(matching(statements, BINDING_CHECK), 1);
  const written = await toolBindings("off_");
  assert.deepEqual(written.map((row) => [row.catalog_id, row.enabled]), [["off_a", false], ["off_b", true], ["off_c", false]]);
  assert.deepEqual(written[1], on);
  const { id, created_at, updated_at, ...off } = written[0]!;
  assert.ok(isId(String(id), "bind"));
  assert.equal(Date.parse(String(created_at)), LISTED_AT.getTime());
  assert.equal(updated_at, created_at);
  assert.deepEqual(off, {
    catalog_kind: "mcp_tool",
    catalog_id: "off_a",
    scope: "org",
    scope_id: "org_off",
    org_id: "org_off",
    guild_id: null,
    agent_id: null,
    enabled: false,
    connection_id: null,
  });

  await insertToolOffBindingsIfAbsent(database.pool, owner, ["off_a", "off_b", "off_c"], RELISTED_AT);
  assert.deepEqual(await toolBindings("off_"), written);
});

test("no_tool_to_turn_off_runs_no_statement", { timeout: 60_000 }, async () => {
  const statements: string[] = [];
  await insertToolOffBindingsIfAbsent(recordStatements(database.pool, statements), { scope: "platform", scopeId: null }, [], LISTED_AT);
  assert.deepEqual(statements, []);
});

test("a_skipped_off_binding_raises_row_missing_though_other_owners_have_one", { timeout: 60_000 }, async () => {
  const platform = { scope: "platform", scopeId: null };
  const org = { scope: "org", scopeId: (await notionLogin("org_skipped")).owner_id };
  const other = { scope: "org", scopeId: (await notionLogin("org_unskipped")).owner_id };
  await insertToolOffBindingsIfAbsent(database.pool, platform, ["skippedoff_a"], LISTED_AT);
  await insertToolOffBindingsIfAbsent(database.pool, other, ["skippedoff_a", "skippedoff_b"], LISTED_AT);
  const written = await toolBindings("skippedoff_");
  await database.pool.query(
    `CREATE FUNCTION skip_off_binding() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`,
  );
  await database.pool.query(
    `CREATE TRIGGER skip_off_binding BEFORE INSERT ON bindings FOR EACH ROW EXECUTE FUNCTION skip_off_binding()`,
  );
  try {
    await assert.rejects(insertToolOffBindingsIfAbsent(database.pool, org, ["skippedoff_a"], LISTED_AT), RowMissing);
    await assert.rejects(insertToolOffBindingsIfAbsent(database.pool, platform, ["skippedoff_a", "skippedoff_b"], LISTED_AT), RowMissing);
    await insertToolOffBindingsIfAbsent(database.pool, platform, ["skippedoff_a"], LISTED_AT);
  } finally {
    await database.pool.query("DROP FUNCTION skip_off_binding() CASCADE");
  }
  assert.deepEqual(await toolBindings("skippedoff_"), written);
});

test("off_bindings_at_the_platform_hold_no_owner_and_are_written_once", { timeout: 60_000 }, async () => {
  const platform = { scope: "platform", scopeId: null };
  await insertToolOffBindingsIfAbsent(database.pool, platform, ["platformoff_a"], LISTED_AT);
  const written = await toolBindings("platformoff_");
  assert.deepEqual(
    written.map((row) => [row.scope, row.scope_id, row.org_id, row.guild_id, row.agent_id, row.enabled]),
    [["platform", null, null, null, null, false]],
  );
  await insertToolOffBindingsIfAbsent(database.pool, platform, ["platformoff_a"], RELISTED_AT);
  assert.deepEqual(await toolBindings("platformoff_"), written);
});

test("a_listing_and_its_off_bindings_are_stored_in_one_transaction_and_an_explicit_binding_stays", { timeout: 60_000 }, async () => {
  const login = await notionLogin("org_together");
  const other = await notionLogin("org_apart");
  await storeMcpToolListing(database.pool, other.id, { tools: tools(2), startOff: null }, LISTED_AT);
  const others = await listMcpTools(database.pool, other.id);
  await database.pool.query(
    `INSERT INTO bindings (id, catalog_kind, catalog_id, scope, scope_id, org_id, enabled, created_at, updated_at)
     VALUES ('bind_together', 'mcp_tool', 'together_b', 'org', 'org_together', 'org_together', TRUE, $1, $1)`,
    [LISTED_AT.toISOString()],
  );
  const listed = tools(100);
  const startOff = { owner: { scope: "org", scopeId: login.owner_id }, namespacedNames: ["together_a", "together_b"] };
  const statements: string[] = [];
  await storeMcpToolListing(recordStatements(database.pool, statements), login.id, { tools: listed, startOff }, RELISTED_AT);
  assert.deepEqual(
    statements.map((text) => text.trim().split(/\s+/).slice(0, 3).join(" ")),
    [
      "BEGIN",
      "SELECT id, mcp_server_id",
      "DELETE FROM mcp_tools",
      "INSERT INTO mcp_tools",
      "INSERT INTO bindings",
      "SELECT 1 FROM",
      "COMMIT",
    ],
  );
  assert.equal(matching(statements, BINDING_CHECK), 1);
  assert.equal((await listMcpTools(database.pool, login.id)).length, 100);
  assert.deepEqual(
    (await toolBindings("together_")).map((row) => [row.catalog_id, row.scope_id, row.enabled]),
    [["together_a", "org_together", false], ["together_b", "org_together", true]],
  );
  assert.deepEqual(await listMcpTools(database.pool, other.id), others);
});

const OPERATOR = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home", "content-type": "application/json" };

test("an_agents_page_stores_a_stale_listing_in_one_insert_and_lists_nothing_for_a_user_who_cannot_see_it", { timeout: 60_000 }, async () => {
  const statements: string[] = [];
  const db = recordStatements(database.pool, statements);
  const notes = new NotesStore(tempDir("guilds-tool-refresh-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  await connectModelProvider(db, "org_home", "deepinfra");
  let listings = 0;
  const mcp = mcpPool(db);
  mcp.session = async () =>
    ({
      async listTools() {
        listings += 1;
        return Array.from({ length: 100 }, (_, index) => ({
          name: `page-${index}`,
          inputSchema: { type: "object" },
          annotations: { destructiveHint: index % 5 === 0 },
        }));
      },
    }) as never;
  const app = await buildApp(database, { db, notes, scripts: agentScripts(db), schedules: agentSchedules(db), mcp });
  try {
    const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: OPERATOR, payload: { name: "refresh" } });
    assert.equal(guild.statusCode, 201, guild.body);
    const agent = await app.inject({
      method: "POST",
      url: `/api/guilds/${guild.json().id}/agents`,
      headers: OPERATOR,
      payload: { name: "refresher", config: { model: TEST_MODEL, browser: false } },
    });
    assert.equal(agent.statusCode, 201, agent.body);
    const url = `/api/agents/${agent.json().id}`;
    const login = await connectNotion("org_home");

    await insertUser(db, { userId: "user_stranger", name: "stranger" }, new Date());
    const denied = await app.inject({ method: "GET", url, headers: { "X-Guilds-User": "user_stranger" } });
    assert.equal(denied.statusCode, 404, denied.body);
    assert.match(denied.body, /agent not found/);
    assert.equal(listings, 0);

    for (const listing of [1, 2]) {
      await expireMcpTools(db, login.mcp_server_id);
      mcp.forgetListings();
      statements.length = 0;
      const page = await app.inject({ method: "GET", url, headers: OPERATOR });
      assert.equal(page.statusCode, 200, page.body);
      assert.equal(listings, listing);
      assert.equal(matching(statements, TOOL_INSERT), 1);
      assert.equal(matching(statements, BINDING_INSERT), 1);
      assert.equal(matching(statements, BINDING_CHECK), 1);
      const card = (page.json().access.mcp as Array<{ slug: string; tools: Array<{ enabled: boolean }> }>).find(
        (row) => row.slug === "notion",
      );
      assert.equal(card?.tools.length, 100);
      assert.equal(card?.tools.filter((tool) => !tool.enabled).length, 20);
    }
  } finally {
    await app.close();
  }
});
