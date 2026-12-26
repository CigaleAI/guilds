import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { searchConnectedWorkspace } from "../../src/builder/connected.js";
import { CONNECTORS } from "../../src/connectors/index.js";
import type { LoadedConnector } from "../../src/connectors/servers.js";
import { ConnectorError, type Adapter } from "../../src/connectors/types.js";
import { encryptPayload } from "../../src/credentials/crypto.js";
import type { McpConnectionRow } from "../../src/db/mcp.js";
import { generationLive } from "../../src/generation/completion.js";
import { McpCallError, McpDisconnectedError, McpError } from "../../src/mcp/errors.js";
import { callOwnedConnectionTool, OPERATOR_TOOL_RESULT_MAX_BYTES, OperatorCallError } from "../../src/mcp/operator-call.js";
import { McpPool, OPERATOR_CALLER } from "../../src/mcp/pool.js";
import { CALL_TOOL_TIMEOUT_MS } from "../../src/mcp/session.js";
import { proxyFetch } from "../../src/net/http.js";
import { logWriter } from "../../src/observability/log.js";
import { sentryCapture } from "../../src/observability/sentry.js";
import { withRemainingToolCalls } from "../../src/toolbox/index.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { FakeDB, FakeSandboxes, fakeStream, makeLoop } from "../helpers/generation.js";
import { restoreConnectorsAfterEach, runConnectors } from "../helpers/installed.js";
import { MemoryMcpDatabase, storedTool } from "../helpers/mcp-database.js";
import { startRenewingMcpFixture, type RenewingMcpFixture } from "../helpers/mcp-fixture.js";
import { WITH_QUOTES } from "../helpers/quotes.js";
import { connectionRow, serverRow } from "../helpers/servers.js";

restoreConnectorsAfterEach();

const A = "test-cred-A-0123456789abcdef";
const B = "test-cred-B-0123456789abcdef";
const C = "test-cred-C-0123456789abcdef";
const REFRESH = "test-cred-R-0123456789abcdef";
const SEARCH = { tool: "search", arguments: {}, caller: OPERATOR_CALLER };
const WITHHELD = /the result was withheld because its credentials could not be verified/;
const PAST = "2026-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";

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

/** The OAuth connector `slug` on the fixture, stored. */
function storedServer(slug = "notion"): LoadedConnector {
  const oauth_client = { client_id: "client", client_secret: null, redirect_uris: [] };
  const server = serverRow(slug, { id: `mcp_${slug}`, auth: "oauth", config: { url: fixture.url, oauth_client } });
  database.servers.push(server);
  return server;
}

/** The login `id` with `token`, stored in place of the one it had. */
function storedLogin(token: string, options: { id?: string; expiresAt?: string; server?: string } = {}): McpConnectionRow {
  const { id = "conn_1", expiresAt = FUTURE, server = "mcp_notion" } = options;
  const [ciphertext, nonce] = encryptPayload({ access_token: token, refresh_token: REFRESH, expires_at: expiresAt });
  const login = connectionRow({ id, mcp_server_id: server, ciphertext, nonce });
  database.connections = [...database.connections.filter((row) => row.id !== id), login];
  database.tools = [
    ...database.tools.filter((row) => row.connection_id !== id),
    storedTool(id, { remote_name: "search", namespaced_name: "notion_search", description: "", input_schema: { type: "object" } }),
  ];
  return login;
}

function operatorCall(connection: McpConnectionRow, server: LoadedConnector) {
  return callOwnedConnectionTool({ mcp: pool, connection, server, tool: "search", arguments: {} });
}

/** Everything written to the log or sent to Sentry while `work` runs, as text, and the lines among it. */
async function logged(work: () => Promise<unknown>): Promise<{ text: string; lines: Array<Record<string, unknown>> }> {
  const chunks: string[] = [];
  const reported: string[] = [];
  const { write } = logWriter;
  const { exception } = sentryCapture;
  logWriter.write = (chunk) => {
    chunks.push(chunk);
  };
  sentryCapture.exception = (level, message, fields, error) => {
    reported.push([level, message, JSON.stringify(fields), error?.stack ?? ""].join(" "));
  };
  try {
    await work();
  } finally {
    logWriter.write = write;
    sentryCapture.exception = exception;
  }
  return {
    text: [...chunks, ...reported].join("\n"),
    lines: chunks.map((chunk) => JSON.parse(chunk) as Record<string, unknown>),
  };
}

/** The value `work` rejects with. */
async function rejection(work: Promise<unknown>): Promise<Error> {
  const [settled] = await Promise.allSettled([work]);
  assert.ok(settled.status === "rejected" && settled.reason instanceof Error);
  return settled.reason;
}

function assertNoCredential(text: string): void {
  assert.doesNotMatch(text, /test-cred/);
}

const RENEWALS = [
  { name: "expired before it was sent", expiresAt: PAST, refused: [], called: [B] },
  { name: "refused with a 401", expiresAt: FUTURE, refused: [A], called: [A, B] },
];

for (const renewal of RENEWALS) {
  test(`an operator's call whose login was ${renewal.name} shows neither credential`, async () => {
    const server = storedServer();
    fixture.issues = [B];
    fixture.refused = new Set(renewal.refused);
    fixture.answer = () => ({ status: 200, text: `roadmap ${A} ${B} ${REFRESH} done` });
    const result = await operatorCall(storedLogin(A, { expiresAt: renewal.expiresAt }), server);
    assert.match(result.content, /^roadmap (\[REDACTED:mcp_conn_1_used_\d\] ){3}done$/);
    assert.equal(result.truncated, false);
    assert.deepEqual(fixture.called, renewal.called, "one retry after a 401, none otherwise");
  });

  test(`an operator's failed call whose login was ${renewal.name} shows neither credential`, async () => {
    const server = storedServer();
    fixture.issues = [B];
    fixture.refused = new Set(renewal.refused);
    fixture.answer = () => ({ status: 500, text: `upstream down for ${A} ${B}` });
    const login = storedLogin(A, { expiresAt: renewal.expiresAt });
    let error = new Error("the call did not fail");
    const { text, lines } = await logged(async () => {
      error = await rejection(operatorCall(login, server));
    });
    assert.ok(error instanceof OperatorCallError && error.status === 502);
    assert.match(error.message, /^notion call failed: mcp 500: upstream down for \[REDACTED:/);
    assertNoCredential(`${error.stack} ${text}`);
    assert.equal(error.cause, undefined);
    assert.deepEqual(fixture.called, renewal.called);
    const line = lines.find((item) => item.operation === "mcp.call");
    assert.equal(line?.message, "a connector tool call failed");
    assert.equal(line?.status, 500);
    assert.equal(line?.connection_id, "conn_1");
  });
}

test("an operator's error is redacted of the login's stored credentials whatever the pool answers", async () => {
  const server = storedServer();
  const login = storedLogin(A);
  for (const [thrown, status] of [[new McpError(`no ${A}`, 500), 502], [new McpDisconnectedError(`no ${A}`), 409]] as const) {
    const mcp = {
      database,
      call: async (): Promise<string> => {
        throw thrown;
      },
    };
    const error = await rejection(callOwnedConnectionTool({ mcp, connection: login, server, tool: "search", arguments: {} }));
    assert.ok(error instanceof OperatorCallError && error.status === status);
    assert.match(error.message, /no \[REDACTED:mcp_conn_1_access_token\]$/);
  }
});

test("an agent's failed call whose login was renewed keeps no credential in its record, prompt, events or logs", async () => {
  storedServer();
  const login = storedLogin(A);
  fixture.issues = [B];
  fixture.refused = new Set([A]);
  fixture.answer = () => ({ status: 500, text: `upstream down for ${B}` });
  const db = new FakeDB({
    tools: [{ type: "function" as const, function: { name: "notion_search", description: "", parameters: { type: "object" } } }],
    mcp: [{ connection_id: "conn_1", server_id: "mcp_notion", slug: "notion", tools: [{ name: "notion_search", remote_name: "search" }] }],
  });
  db.mcp_connection = login;
  db.mcp_server = { id: "mcp_notion", slug: "notion" };
  const loop = makeLoop(db, {}, tempDir("guilds-cred-"), new FakeSandboxes(), { mcp: pool });
  const published: unknown[] = [];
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
    const record = db.messages.find((row) => (row.payload as Record<string, unknown>).role === "tool");
    const error = (record?.metadata as Record<string, unknown>).error;
    assert.match(String(error), /^mcp 500: upstream down for \[REDACTED:mcp_conn_1_used_\d\]$/);
    assert.equal((record?.payload as Record<string, unknown>).content, withRemainingToolCalls(`ERROR: ${String(error)}`, 49));
    assert.ok(JSON.stringify(published).includes("upstream down for"));
    assertNoCredential(JSON.stringify([db.messages, db.llm_histories, published]) + text);
    const line = lines.find((item) => item.operation === "tool.notion_search");
    assert.equal(line?.message, "a connection's tool call failed");
    assert.equal(line?.error_type, "McpError");
    assert.equal(line?.status, 500);
    assert.equal(line?.traceback, null);
  } finally {
    generationLive.streamCompletion = streamCompletion;
  }
});

const UNVERIFIED: Array<{ name: string; reread: () => Promise<McpConnectionRow | null> }> = [
  {
    name: "cannot be read again",
    reread: async () => {
      throw new Error(`terminated ${A}`);
    },
  },
  { name: "cannot be decrypted again", reread: async () => connectionRow({ id: "conn_1" }) },
];

for (const { name, reread } of UNVERIFIED) {
  for (const status of [200, 500]) {
    test(`a call answered ${status} is withheld and not repeated when its login ${name}`, async () => {
      const server = storedServer();
      const login = storedLogin(A);
      fixture.answer = () => ({ status, text: `created page for ${A}` });
      database.getMcpConnection = reread;
      const { text, lines } = await logged(async () => {
        const error = await rejection(operatorCall(login, server));
        assert.ok(error instanceof OperatorCallError && error.status === 502);
        assert.match(error.message, WITHHELD);
        assert.doesNotMatch(error.message, /created page/);
      });
      assert.deepEqual(fixture.called, [A]);
      assertNoCredential(text);
      assert.equal(lines.find((line) => line.operation === "mcp.redact")?.connection_id, "conn_1");
    });
  }
}

test("a call on a login that cannot be decrypted is refused before anything is sent", async () => {
  const error = await rejection(pool.call(connectionRow({ id: "conn_1" }), storedServer(), SEARCH));
  assert.ok(error instanceof McpError && error.status === 502);
  assert.match(error.message, /refused because its credentials could not be read/);
  assert.deepEqual(fixture.called, []);
});

test("a call whose login is deleted while it runs is redacted of what it ran with", async () => {
  const server = storedServer();
  const login = storedLogin(A);
  fixture.answer = () => {
    database.connections = [];
    return { status: 200, text: `found ${A}` };
  };
  assert.equal(await pool.call(login, server, SEARCH), "found [REDACTED:mcp_conn_1_used_1]");
});

test("credentials of a pooled session, a retry and another call's rotation do not survive the byte cap", async () => {
  const server = storedServer();
  await pool.call(storedLogin(A), server, SEARCH);
  fixture.called = [];
  fixture.issues = [B];
  fixture.refused = new Set([A]);
  const words = "ordinary ".repeat(Math.floor((OPERATOR_TOOL_RESULT_MAX_BYTES - 200) / 9));
  fixture.answer = () => {
    storedLogin(C);
    return { status: 200, text: words + `${A} ${B} ${C} `.repeat(20) };
  };
  const stale = database.connections[0];
  assert.ok(stale);
  const result = await operatorCall(stale, server);
  assert.deepEqual(fixture.called, [A, B]);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(result.content) <= OPERATOR_TOOL_RESULT_MAX_BYTES + "\n[truncated]".length);
  assert.ok(result.content.startsWith(words));
  assert.doesNotMatch(result.content.slice(words.length), /test/, "no credential, nor the start of one");
});

test("a pooled session's credential is redacted when the login already holds another", async () => {
  const server = storedServer();
  await pool.call(storedLogin(A), server, SEARCH);
  fixture.answer = () => ({ status: 200, text: `found ${A} ${B}` });
  const result = await pool.call(storedLogin(B), server, SEARCH);
  assert.deepEqual(fixture.called, [A, A]);
  assert.match(result, /^found \[REDACTED:\S+\] \[REDACTED:\S+\]$/);
});

test("a call is redacted of its own login's credentials and no other login's", async () => {
  const server = storedServer();
  const first = storedLogin(A, { id: "conn_x" });
  const second = storedLogin(B, { id: "conn_y" });
  fixture.answer = () => ({ status: 200, text: `${A} ${B}` });
  const [ofFirst, ofSecond] = await Promise.all([pool.call(first, server, SEARCH), pool.call(second, server, SEARCH)]);
  assert.equal(ofFirst, `[REDACTED:mcp_conn_x_used_1] ${B}`);
  assert.equal(ofSecond, `${A} [REDACTED:mcp_conn_y_used_1]`);
});

test("a result that holds no credential is answered as it came, and a disconnected login stays disconnected", async () => {
  const server = storedServer();
  const login = storedLogin(A);
  assert.equal(await pool.call(login, server, SEARCH), "pong");
  assert.deepEqual(fixture.called, [A]);
  const error = await rejection(pool.call({ ...login, status: "disconnected" }, server, SEARCH));
  assert.ok(error instanceof McpDisconnectedError);
  assert.equal(error.message, "connection is not connected");
  assert.deepEqual(fixture.called, [A]);
});

test("a login whose renewal is refused is a disconnected error, and an operator's 403 a rejected key", async () => {
  const server = storedServer();
  const error = await rejection(pool.call(storedLogin(A, { expiresAt: PAST }), server, SEARCH));
  assert.ok(error instanceof McpDisconnectedError);
  assert.deepEqual(database.saved, ["conn_1:disconnected"]);
  fixture.answer = () => ({ status: 403, text: `denied ${A}` });
  const denied = await rejection(operatorCall(storedLogin(A), server));
  assert.ok(denied instanceof OperatorCallError && denied.status === 422);
  assert.equal(denied.message, "api key was rejected");
});

/** The Notion connector with `call` as its own code. */
function runNotionCall(call: NonNullable<Adapter["call"]>): void {
  runConnectors(CONNECTORS.withAdapter("notion", { call }));
}

test("a connector's exception is logged by its class, status and login, with none of its contents", async () => {
  const server = storedServer();
  const login = storedLogin(A);
  const nested = new TypeError(`fetch failed ${A}`, { cause: new Error(`socket ${A}`, { cause: { header: `Bearer ${A}` } }) });
  const cases = [
    { thrown: nested, error_type: "TypeError", status: undefined, kind: McpCallError },
    { thrown: new ConnectorError(`provider said ${A}`, 503), error_type: "McpError", status: 503, kind: McpError },
  ];
  for (const { thrown, error_type, status, kind } of cases) {
    runNotionCall(async () => {
      throw thrown;
    });
    let error = new Error("the call did not fail");
    const { text, lines } = await logged(async () => {
      error = await rejection(pool.call(login, server, SEARCH));
    });
    assert.ok(error instanceof kind);
    assert.equal(error.name, error_type);
    assert.equal(error.cause, undefined);
    assertNoCredential(`${error.stack} ${text}`);
    assert.doesNotMatch(text, /fetch failed|socket|provider said/);
    assert.equal(lines.length, 1);
    const [line] = lines;
    assert.deepEqual(
      [line?.message, line?.error_type, line?.status, line?.connection_id, line?.traceback],
      ["a connector tool call failed", error_type, status, "conn_1", null],
    );
  }
});

test("a reply that does not parse is not quoted, as its excerpt may hold part of a credential", async () => {
  const server = storedServer();
  runNotionCall(async () => String(JSON.parse(`${B} is not JSON`)));
  const error = await rejection(pool.call(storedLogin(A), server, SEARCH));
  assert.ok(error instanceof McpCallError);
  assert.equal(error.name, "SyntaxError");
  assert.equal(error.message, "a reply could not be parsed");
});

/** Runs the Quotes State hook on a login whose first credential, A, it refuses, so `read` gets B. */
function renewedState(read: (token: string) => unknown) {
  const server = storedServer("quotes");
  fixture.issues = [B];
  runConnectors(
    WITH_QUOTES.withAdapter("quotes", {
      state: async ({ access_token = "" }) => {
        if (access_token === A) {
          throw new ConnectorError("expired", 401);
        }
        return read(access_token);
      },
    }),
  );
  return pool.state([{ connection: storedLogin(A, { server: "mcp_quotes" }), server }]);
}

test("a State value is redacted of the credential its hook renewed", async () => {
  const state = await renewedState((token) => ({ price: 3200, echoed: `${A} ${token}` }));
  assert.match(JSON.stringify(state), /^\{"quotes":\{"price":3200,"echoed":"\[REDACTED:access_token\] \[REDACTED:mcp_conn_1_used_\d\]"\}\}$/);
});

test("a State hook that fails leaves none of its words in State or the logs", async () => {
  const { text, lines } = await logged(async () => {
    const state = await renewedState((token) => {
      throw new ConnectorError(`provider said ${A} ${token}`, 500);
    });
    assert.deepEqual(state, { quotes: { unavailable: "state hook failed" } });
  });
  assertNoCredential(text);
  assert.doesNotMatch(text, /provider said/);
  const line = lines.find((item) => item.operation === "mcp.state");
  assert.deepEqual([line?.message, line?.error_type], ["connector state quotes: state hook failed", "McpError"]);
});

test("a State value whose login cannot be read before or after its hook is unavailable", async () => {
  database.getMcpConnection = async () => {
    throw new Error("terminated");
  };
  assert.deepEqual(await renewedState((token) => token), { quotes: { unavailable: "state hook failed" } });
  const unreadable = connectionRow({ id: "conn_1", mcp_server_id: "mcp_quotes" });
  assert.deepEqual(await pool.state([{ connection: unreadable, server: storedServer("quotes") }]), {
    quotes: { unavailable: "credentials could not be read" },
  });
});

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
  storedServer();
  storedLogin(A);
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
  storedServer();
  storedLogin(A);
  pool.call = async () => `nothing for ${A}`;
  assert.equal((await builderSearch()).raw_excerpt, "nothing for [REDACTED:mcp_conn_1_access_token]");
});
