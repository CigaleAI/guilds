import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { searchConnectedWorkspace } from "../../src/builder/connected.js";
import { McpPool } from "../../src/mcp/pool.js";
import { CALL_TOOL_TIMEOUT_MS } from "../../src/mcp/session.js";
import { proxyFetch } from "../../src/net/http.js";
import {
  A,
  B,
  ESCAPED_A,
  ESCAPED_B,
  JSON_WRITERS,
  assertNoCredential,
  assertNoEscapedCredential,
  runRenewedNotionCall,
  storedLogin,
  storedServer,
  stringsIn,
} from "../helpers/credential-protection.js";
import { HEX_MASTER_KEY } from "../helpers/env.js";
import { restoreConnectorsAfterEach } from "../helpers/installed.js";
import { MemoryMcpDatabase } from "../helpers/mcp-database.js";
import { startRenewingMcpFixture, type RenewingMcpFixture } from "../helpers/mcp-fixture.js";

restoreConnectorsAfterEach();

let fixture: RenewingMcpFixture;
let database: MemoryMcpDatabase;
let pool: McpPool;

beforeEach(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  fixture = await startRenewingMcpFixture();
  database = new MemoryMcpDatabase();
  pool = new McpPool(database);
  pool.endpointFetch = proxyFetch("", CALL_TOOL_TIMEOUT_MS);
});

afterEach(() => fixture.close());

/** The Builder's search of the organisation's Notion workspace. */
function builderSearch() {
  const db = {
    getMcpServer: (id: string) => database.getMcpServer(id),
    getMcpServerBySlug: async () => database.servers[0] ?? null,
    listServers: async () => database.servers,
    listMcpConnections: async () => database.connections.map((row) => ({ ...row, org_id: "org_1", guild_id: null, agent_id: null })),
    listMcpTools: (id: string) => database.listMcpTools(id),
  };
  return searchConnectedWorkspace({ db, mcp: pool }, "org_1", "notion", "roadmap");
}

test("the Builder's workspace search keeps titles and no credential, in hits, an excerpt or an error", async () => {
  storedServer(database, fixture.url);
  storedLogin(database, A);
  fixture.issues = [B];
  fixture.refused = new Set([A]);
  const page = { id: "pg_1", object: "page", title: "Roadmap", snippet: `seen ${A} ${B}` };
  fixture.answer = () => ({ status: 200, text: JSON.stringify({ results: [page] }) });
  const found = await builderSearch();
  assert.equal(found.hits[0]?.title, "Roadmap");
  assert.match(found.hits[0]?.snippet ?? "", /^seen \[REDACTED:/);
  assertNoCredential(JSON.stringify(found));

  fixture.answer = () => ({ status: 200, text: `${"nothing ".repeat(498)}${B}` });
  const excerpt = await builderSearch();
  assert.match(excerpt.raw_excerpt ?? "", /^nothing nothing/);
  assert.doesNotMatch(excerpt.raw_excerpt ?? "", /test/);

  fixture.answer = () => ({ status: 500, text: `down ${B}` });
  const failed = await builderSearch();
  assert.equal(failed.error, "search failed");
  assert.equal(failed.connected, true);
  assertNoCredential(JSON.stringify(failed));
});

test("the Builder redacts a stored credential whatever the pool answers", async () => {
  storedServer(database, fixture.url);
  storedLogin(database, A);
  pool.call = async () => `nothing for ${A}`;
  assert.equal((await builderSearch()).raw_excerpt, "nothing for [REDACTED:mcp_conn_1_access_token]");
});

for (const { name, write } of JSON_WRITERS) {
  test(`the Builder's workspace search parses no credential out of a result that writes it ${name}`, async () => {
    storedServer(database, fixture.url);
    const results = { results: [{ id: "pg_1", object: "page", title: "Roadmap", snippet: `seen ${ESCAPED_A} ${ESCAPED_B}` }] };
    const note = { note: `nothing for ${ESCAPED_A} ${ESCAPED_B}` };
    const inContent = (text: string) => write({ content: [{ type: "text", text }] });
    for (const [found, empty] of [
      [write(results), write(note)],
      [inContent(write(results)), inContent(write(note))],
    ] as const) {
      storedLogin(database, ESCAPED_A);
      runRenewedNotionCall(fixture, ESCAPED_A, ESCAPED_B, () => found);
      const search = await builderSearch();
      assert.equal(search.hits[0]?.title, "Roadmap");
      assert.match(search.hits[0]?.snippet ?? "", /^seen \[REDACTED:\S+\] \[REDACTED:\S+\]$/);
      assertNoEscapedCredential([JSON.stringify(search), ...stringsIn(search)].join("\n"));

      storedLogin(database, ESCAPED_A);
      runRenewedNotionCall(fixture, ESCAPED_A, ESCAPED_B, () => empty);
      const excerpt = await builderSearch();
      assert.match(excerpt.raw_excerpt ?? "", /nothing for \[REDACTED:/);
      assertNoEscapedCredential([JSON.stringify(excerpt), ...stringsIn(excerpt)].join("\n"));
    }
  });

  test(`the Builder redacts a stored credential the pool answers with, written ${name}`, async () => {
    storedServer(database, fixture.url);
    storedLogin(database, ESCAPED_A);
    pool.call = async () => write({ results: [{ id: "pg_1", title: "Roadmap", snippet: ESCAPED_A }] });
    const [hit] = (await builderSearch()).hits;
    assert.deepEqual([hit?.title, hit?.snippet], ["Roadmap", "[REDACTED:mcp_conn_1_access_token]"]);
  });
}
