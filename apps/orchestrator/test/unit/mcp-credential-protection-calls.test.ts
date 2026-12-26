import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ConnectorError } from "../../src/connectors/types.js";
import type { McpConnectionRow } from "../../src/db/mcp.js";
import { generationLive } from "../../src/generation/completion.js";
import type { RunEvent } from "../../src/generation/events.js";
import { isJsonObject } from "../../src/lib/json.js";
import { McpDisconnectedError, McpError } from "../../src/mcp/errors.js";
import { McpPool } from "../../src/mcp/pool.js";
import { CALL_TOOL_TIMEOUT_MS } from "../../src/mcp/session.js";
import { proxyFetch } from "../../src/net/http.js";
import { withRemainingToolCalls } from "../../src/toolbox/index.js";
import {
  A,
  B,
  ESCAPED_A,
  ESCAPED_B,
  JSON_WRITERS,
  SEARCH,
  assertNoCredential,
  assertNoEscapedCredential,
  logged,
  namedForCredentials,
  rejection,
  runRenewedNotionCall,
  storedLogin,
  storedServer,
  stringsIn,
} from "../helpers/credential-protection.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { FakeDB, FakeSandboxes, fakeStream, makeLoop } from "../helpers/generation.js";
import { restoreConnectorsAfterEach } from "../helpers/installed.js";
import { parseJsonObjectOrFail } from "../helpers/json.js";
import { MemoryMcpDatabase } from "../helpers/mcp-database.js";
import { startRenewingMcpFixture, type RenewingMcpFixture } from "../helpers/mcp-fixture.js";
import { connectionRow } from "../helpers/servers.js";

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

/** An agent's generation that calls the Notion login `login` once: its tool record, everything it kept or published, and its log. */
async function agentCall(login: McpConnectionRow) {
  const db = new FakeDB({
    tools: [{ type: "function" as const, function: { name: "notion_search", description: "", parameters: { type: "object" } } }],
    mcp: [{ connection_id: "conn_1", server_id: "mcp_notion", slug: "notion", tools: [{ name: "notion_search", remote_name: "search" }] }],
  });
  db.mcp_connection = login;
  db.mcp_server = { id: "mcp_notion", slug: "notion" };
  const loop = makeLoop(db, {}, tempDir("guilds-cred-"), new FakeSandboxes(), { mcp: pool });
  const published: RunEvent[] = [];
  const publish = loop.events.publish.bind(loop.events);
  loop.events.publish = async (runId, ...event) => {
    published.push(event);
    await publish(runId, ...event);
  };
  const { streamCompletion } = generationLive;
  generationLive.streamCompletion = fakeStream(db, [
    { id: "call_1", type: "function" as const, function: { name: "notion_search", arguments: "{}" } },
  ]);
  try {
    const { text, lines } = await logged(() => loop.generator.generate("r_1", 1));
    const record = db.messages.find((row) => isJsonObject(row.payload) && row.payload.role === "tool");
    return {
      record,
      published: JSON.stringify(published),
      everything: JSON.stringify([db.messages, db.llm_histories, published]) + text,
      line: lines.find((item) => item.operation === "tool.notion_search"),
    };
  } finally {
    generationLive.streamCompletion = streamCompletion;
  }
}

test("an agent's failed call whose login was renewed keeps no credential in its record, prompt, events or logs", async () => {
  storedServer(database, fixture.url);
  const login = storedLogin(database, A);
  fixture.issues = [B];
  fixture.refused = new Set([A]);
  fixture.answer = () => ({ status: 500, text: `upstream down for ${B}` });
  const { record, published, everything, line } = await agentCall(login);
  assert.ok(record && isJsonObject(record.metadata) && isJsonObject(record.payload));
  const { error } = record.metadata;
  assert.match(String(error), /^mcp 500: upstream down for \[REDACTED:mcp_conn_1_used_\d\]$/);
  assert.equal(record.payload.content, withRemainingToolCalls(`ERROR: ${String(error)}`, 49));
  assert.ok(published.includes("upstream down for"));
  assertNoCredential(everything);
  assert.equal(line?.message, "a connection's tool call failed");
  assert.equal(line?.error_type, "McpError");
  assert.equal(line?.status, 500);
  assert.equal(line?.traceback, null);
});

test("an agent's call that fails with an error named for a credential is logged under a fixed class", async () => {
  storedServer(database, fixture.url);
  const login = storedLogin(database, A);
  runRenewedNotionCall(fixture, A, B, () => {
    throw namedForCredentials(new Error("down"));
  });
  const inCall = await agentCall(login);
  assertNoCredential(inCall.everything);
  assert.equal(inCall.line?.error_type, "Error");

  database.getMcpConnection = async () => {
    throw namedForCredentials(new Error("terminated"));
  };
  const beforeCall = await agentCall(login);
  assertNoCredential(beforeCall.everything);
  assert.equal(beforeCall.line?.error_type, "Error");
});

test("a call on a login that cannot be decrypted is refused before anything is sent", async () => {
  const error = await rejection(pool.call(connectionRow({ id: "conn_1" }), storedServer(database, fixture.url), SEARCH));
  assert.ok(error instanceof McpError && error.status === 502);
  assert.match(error.message, /refused because its credentials could not be read/);
  assert.deepEqual(fixture.called, []);
});

test("a call whose login is deleted while it runs is redacted of what it ran with", async () => {
  const server = storedServer(database, fixture.url);
  const login = storedLogin(database, A);
  fixture.answer = () => {
    database.connections = [];
    return { status: 200, text: `found ${A}` };
  };
  assert.equal(await pool.call(login, server, SEARCH), "found [REDACTED:mcp_conn_1_used_1]");
});

test("a pooled session's credential is redacted when the login already holds another", async () => {
  const server = storedServer(database, fixture.url);
  await pool.call(storedLogin(database, A), server, SEARCH);
  fixture.answer = () => ({ status: 200, text: `found ${A} ${B}` });
  const result = await pool.call(storedLogin(database, B), server, SEARCH);
  assert.deepEqual(fixture.called, [A, A]);
  assert.match(result, /^found \[REDACTED:\S+\] \[REDACTED:\S+\]$/);
});

test("a call is redacted of its own login's credentials and no other login's", async () => {
  const server = storedServer(database, fixture.url);
  const first = storedLogin(database, A, { id: "conn_x" });
  const second = storedLogin(database, B, { id: "conn_y" });
  fixture.answer = () => ({ status: 200, text: `${A} ${B}` });
  const [ofFirst, ofSecond] = await Promise.all([pool.call(first, server, SEARCH), pool.call(second, server, SEARCH)]);
  assert.equal(ofFirst, `[REDACTED:mcp_conn_x_used_1] ${B}`);
  assert.equal(ofSecond, `${A} [REDACTED:mcp_conn_y_used_1]`);
});

test("a result that holds no credential is answered as it came, and a disconnected login stays disconnected", async () => {
  const server = storedServer(database, fixture.url);
  const login = storedLogin(database, A);
  assert.equal(await pool.call(login, server, SEARCH), "pong");
  assert.deepEqual(fixture.called, [A]);
  const error = await rejection(pool.call({ ...login, status: "disconnected" }, server, SEARCH));
  assert.ok(error instanceof McpDisconnectedError);
  assert.equal(error.message, "connection is not connected");
  assert.deepEqual(fixture.called, [A]);
});

for (const { name, write } of JSON_WRITERS) {
  test(`a result and an error that write a credential ${name} show none of it, before or after they are parsed`, async () => {
    const server = storedServer(database, fixture.url);
    const page = { title: "Roadmap", [ESCAPED_A]: 1, seen: [`${ESCAPED_A} and ${ESCAPED_B}`] };
    runRenewedNotionCall(fixture, ESCAPED_A, ESCAPED_B, () => write({ ...page, inner: write(page) }));
    const result = await pool.call(storedLogin(database, ESCAPED_A), server, SEARCH);
    assertNoEscapedCredential(result);
    const parsed = parseJsonObjectOrFail(result);
    assert.equal(parsed.title, "Roadmap");
    assertNoEscapedCredential(stringsIn(parsed).join("\n"));
    assert.ok(typeof parsed.inner === "string");
    const inner = parseJsonObjectOrFail(parsed.inner);
    assert.equal(inner.title, "Roadmap");
    assertNoEscapedCredential(stringsIn(inner).join("\n"));

    runRenewedNotionCall(fixture, ESCAPED_A, ESCAPED_B, () => {
      throw new ConnectorError(`refused ${write(page)}`, 500);
    });
    const error = await rejection(pool.call(storedLogin(database, ESCAPED_A), server, SEARCH));
    assert.match(error.message, /^refused \{"title":"Roadmap"/);
    assertNoEscapedCredential(`${error.message} ${error.stack}`);
  });
}
