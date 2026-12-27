import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { buildApp } from "../../src/app.js";
import { getMcpServerBySlug } from "../../src/connectors/servers.js";
import type { Database } from "../../src/db/client.js";
import { connectMcp, expireMcpTools, listMcpTools } from "../../src/db/mcp.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const OPERATOR = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home", "content-type": "application/json" };

let dbName: string;
let database: Database;

beforeEach(async () => {
  dbName = uniqueDbName("agent_platform_mcp_refresh_failure");
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  database = await connect(await createIsolatedDatabase(dbName));
});

afterEach(async () => {
  await database.close();
  await dropIsolatedDatabase(dbName);
});

async function toolBindings(): Promise<Array<Record<string, unknown>>> {
  const result = await database.pool.query<Record<string, unknown>>(
    "SELECT * FROM bindings WHERE catalog_kind = 'mcp_tool' ORDER BY catalog_id, scope",
  );
  return result.rows;
}

/** What PostgreSQL does with each new row of `table` that `rows` selects: raises an error, or skips it without one. */
type InsertFault = { name: string; table: "bindings" | "mcp_tools"; rows: string; action: string };

const RAISE = "RAISE EXCEPTION 'insert refused'";
const SKIP = "RETURN NULL";

const FAULTS: InsertFault[] = [
  { name: "off_bindings_fail", table: "bindings", rows: "NEW.catalog_kind = 'mcp_tool'", action: RAISE },
  { name: "off_bindings_are_skipped", table: "bindings", rows: "NEW.catalog_kind = 'mcp_tool'", action: SKIP },
  { name: "tools_are_all_skipped", table: "mcp_tools", rows: "TRUE", action: SKIP },
  { name: "tools_are_skipped_in_part", table: "mcp_tools", rows: "NEW.namespaced_name = 'notion_new'", action: SKIP },
];

/** Puts `fault` in place, until the function it returns is called. */
async function injectInsertFault({ table, rows, action }: InsertFault): Promise<() => Promise<void>> {
  await database.pool.query(
    `CREATE FUNCTION insert_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${action}; END $$`,
  );
  await database.pool.query(
    `CREATE TRIGGER insert_fault BEFORE INSERT ON ${table}
     FOR EACH ROW WHEN (${rows}) EXECUTE FUNCTION insert_fault()`,
  );
  return async () => {
    await database.pool.query("DROP FUNCTION insert_fault() CASCADE");
  };
}

for (const fault of FAULTS) {
  test(`a_refresh_whose_${fault.name}_keeps_the_prior_listing_and_the_next_page_refreshes_again`, { timeout: 60_000 }, async () => {
    const db = database.pool;
    const notes = new NotesStore(tempDir("guilds-refresh-failure-notes-"), templatesRoot());
    await notes.ensureSystemPrompt();
    await connectModelProvider(db, "org_home", "deepinfra");
    const remote = { listings: 0, tools: [{ name: "kept" }, { name: "removed" }] as Array<Record<string, unknown>> };
    const mcp = mcpPool(db);
    mcp.session = async () =>
      ({
        async listTools() {
          remote.listings += 1;
          return remote.tools;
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
      const server = (await getMcpServerBySlug(db, "notion"))!;
      const login = await connectMcp(
        db,
        {
          connectionId: "conn_refresh",
          bindingId: "bind_refresh",
          serverId: server.id,
          ownerScope: "org",
          ownerId: "org_home",
          ciphertext: Buffer.from([1]),
          nonce: Buffer.from([2]),
          status: "connected",
        },
        new Date(),
      );
      /** The tools the agent's page shows for the login, each with whether it is on. */
      const pageTools = async (): Promise<Array<[string, boolean]>> => {
        const page = await app.inject({ method: "GET", url: `/api/agents/${agent.json().id}`, headers: OPERATOR });
        assert.equal(page.statusCode, 200, page.body);
        const cards = page.json().access.mcp as Array<{ slug: string; tools: Array<{ remote_name: string; enabled: boolean }> }>;
        const card = cards.find((row) => row.slug === "notion");
        return (card?.tools ?? []).map((tool) => [tool.remote_name, tool.enabled]);
      };

      assert.deepEqual(await pageTools(), [["kept", true], ["removed", true]]);
      assert.equal(remote.listings, 1);

      const selected = await app.inject({
        method: "PUT",
        url: "/api/bindings",
        headers: OPERATOR,
        payload: { catalog_kind: "mcp_tool", catalog_id: "notion_kept", scope: "agent", scope_id: agent.json().id, enabled: true },
      });
      assert.equal(selected.statusCode, 200, selected.body);
      await expireMcpTools(db, server.id);
      mcp.forgetListings();
      remote.tools = [{ name: "kept" }, { name: "new", annotations: { destructiveHint: true } }];
      const priorRows = await listMcpTools(db, login.id);
      const priorBindings = await toolBindings();
      assert.equal(priorBindings.length, 1);

      const removeInsertFault = await injectInsertFault(fault);
      assert.deepEqual(await pageTools(), [["kept", true], ["removed", true]]);
      assert.equal(remote.listings, 2);
      assert.deepEqual(await listMcpTools(db, login.id), priorRows);
      assert.deepEqual(await toolBindings(), priorBindings);

      await removeInsertFault();
      assert.deepEqual(await pageTools(), [["kept", true], ["new", false]]);
      assert.equal(remote.listings, 3);
      assert.deepEqual((await listMcpTools(db, login.id)).map((row) => row.remote_name), ["kept", "new"]);
      assert.deepEqual(
        (await toolBindings()).map((row) => [row.catalog_id, row.scope, row.enabled]),
        [["notion_kept", "agent", true], ["notion_new", "org", false]],
      );

      assert.deepEqual(await pageTools(), [["kept", true], ["new", false]]);
      assert.equal(remote.listings, 3);
    } finally {
      await app.close();
    }
  });
}
