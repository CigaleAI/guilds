import assert from "node:assert/strict";
import { test } from "node:test";
import type { McpConnectionRow, NewMcpTool } from "../../src/db/mcp.js";
import { McpError } from "../../src/mcp/errors.js";
import { McpPool, TOOLS_TTL_MS } from "../../src/mcp/pool.js";
import { currentTools } from "../../src/mcp/service.js";
import { MemoryMcpDatabase, storedTool } from "../helpers/mcp-database.js";
import { connectionRow, serverRow } from "../helpers/servers.js";

const NOTION = serverRow("notion", { id: "mcp_notion", auth: "oauth" });
const LOGIN = connectionRow({ id: "conn_1" });

/** A database that counts the listings stored in it, and refuses to store one, or its Off bindings, while told to. */
class CountingMcpDatabase extends MemoryMcpDatabase {
  replacements = 0;
  refused: "listing" | "bindings" | null = null;

  override async replaceMcpTools(connectionId: string, tools: NewMcpTool[], now: Date): Promise<void> {
    if (this.refused === "listing") {
      throw new Error("insert refused");
    }
    this.replacements += 1;
    await super.replaceMcpTools(connectionId, tools, now);
  }

  override async insertToolOffBindingsIfAbsent(
    ...args: Parameters<MemoryMcpDatabase["insertToolOffBindingsIfAbsent"]>
  ): Promise<void> {
    if (this.refused === "bindings") {
      throw new Error("insert refused");
    }
    await super.insertToolOffBindingsIfAbsent(...args);
  }
}

/** A pool whose login stored the tool `stored` `ageMs` ago, on a server that lists `listed`, or fails while `remote.down`. */
function refreshingPool(ageMs: number) {
  const database = new CountingMcpDatabase();
  const stored = { remote_name: "stored", namespaced_name: "notion_stored", description: "", input_schema: { type: "object" } };
  database.tools = [storedTool("conn_1", stored, new Date(Date.now() - ageMs).toISOString())];
  const remote = { listings: 0, down: false };
  const pool = new McpPool(database);
  pool.session = async () =>
    ({
      async listTools() {
        remote.listings += 1;
        if (remote.down) {
          throw new McpError("mcp 503", 503);
        }
        return [{ name: "listed", inputSchema: {}, annotations: { destructiveHint: true } }];
      },
    }) as never;
  const names = async (connection: McpConnectionRow = LOGIN) =>
    (await currentTools(pool, connection, NOTION)).map((tool) => tool.remote_name);
  return { database, pool, remote, names };
}

const STALE_MS = TOOLS_TTL_MS + 60_000;

test("a_fresh_listing_is_answered_as_stored_without_listing_or_replacing", async () => {
  const { database, remote, names } = refreshingPool(60_000);
  assert.deepEqual(await names(), ["stored"]);
  assert.deepEqual([remote.listings, database.replacements], [0, 0]);
});

test("a_stale_listing_is_listed_and_replaced_once", async () => {
  const { database, remote, names } = refreshingPool(STALE_MS);
  assert.deepEqual(await names(), ["listed"]);
  assert.deepEqual(await names(), ["listed"]);
  assert.deepEqual([remote.listings, database.replacements], [1, 1]);
  assert.equal(database.bindings.get("mcp_tool:notion_listed:org_1")?.enabled, false);
});

test("a_forced_sync_lists_and_replaces_a_fresh_listing", async () => {
  const { database, pool, remote } = refreshingPool(60_000);
  const tools = await pool.syncTools(LOGIN, NOTION, { force: true });
  assert.deepEqual(tools.map((tool) => tool.remote_name), ["listed"]);
  assert.deepEqual([remote.listings, database.replacements], [1, 1]);
});

test("a_disconnected_login_answers_its_stored_tools_without_listing", async () => {
  const { database, remote, names } = refreshingPool(STALE_MS);
  assert.deepEqual(await names(connectionRow({ id: "conn_1", status: "disconnected" })), ["stored"]);
  assert.deepEqual([remote.listings, database.replacements], [0, 0]);
});

test("a_failed_remote_listing_answers_the_stored_tools_and_the_next_use_lists_again", async () => {
  const { database, remote, names } = refreshingPool(STALE_MS);
  remote.down = true;
  assert.deepEqual(await names(), ["stored"]);
  assert.equal(database.replacements, 0);
  remote.down = false;
  assert.deepEqual(await names(), ["listed"]);
  assert.deepEqual([remote.listings, database.replacements], [2, 1]);
});

test("a_listing_that_cannot_be_stored_answers_the_stored_tools_and_the_next_use_lists_again", async () => {
  const { database, remote, names } = refreshingPool(STALE_MS);
  database.refused = "listing";
  assert.deepEqual(await names(), ["stored"]);
  database.refused = null;
  assert.deepEqual(await names(), ["listed"]);
  assert.deepEqual([remote.listings, database.replacements], [2, 1]);
});

test("off_bindings_that_cannot_be_stored_fail_the_sync", async () => {
  const { database, pool } = refreshingPool(STALE_MS);
  database.refused = "bindings";
  await assert.rejects(pool.syncTools(LOGIN, NOTION), /insert refused/);
});
