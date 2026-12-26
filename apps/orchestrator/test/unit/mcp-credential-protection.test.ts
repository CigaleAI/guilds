import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { inspect } from "node:util";
import { searchConnectedWorkspace } from "../../src/builder/connected.js";
import { CONNECTORS } from "../../src/connectors/index.js";
import type { LoadedConnector } from "../../src/connectors/servers.js";
import { ConnectorError, type Adapter } from "../../src/connectors/types.js";
import { encryptPayload } from "../../src/credentials/crypto.js";
import type { McpConnectionRow } from "../../src/db/mcp.js";
import { generationLive } from "../../src/generation/completion.js";
import { GithubError } from "../../src/github/index.js";
import { AgentFileError } from "../../src/lib/agent-file.js";
import { isJsonObject, type JsonObject } from "../../src/lib/json.js";
import { McpCallError, McpDisconnectedError, McpError, McpSessionGoneError } from "../../src/mcp/errors.js";
import { callOwnedConnectionTool, OPERATOR_TOOL_RESULT_MAX_BYTES, OperatorCallError } from "../../src/mcp/operator-call.js";
import { McpPool, OPERATOR_CALLER, STATE_MAX_BYTES } from "../../src/mcp/pool.js";
import { CALL_TOOL_TIMEOUT_MS } from "../../src/mcp/session.js";
import { proxyFetch } from "../../src/net/http.js";
import { OAuthError, OAuthReauthError, OAuthUnsupportedError } from "../../src/oauth/index.js";
import { logWriter } from "../../src/observability/log.js";
import { sentryCapture } from "../../src/observability/sentry.js";
import { ToolArgumentError } from "../../src/toolbox/errors.js";
import { withRemainingToolCalls } from "../../src/toolbox/index.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { FakeDB, FakeSandboxes, fakeStream, makeLoop } from "../helpers/generation.js";
import { restoreConnectorsAfterEach, runConnectors } from "../helpers/installed.js";
import { parseJsonObjectOrFail } from "../helpers/json.js";
import { MemoryMcpDatabase, storedTool } from "../helpers/mcp-database.js";
import { startRenewingMcpFixture, type RenewingMcpFixture } from "../helpers/mcp-fixture.js";
import { WITH_QUOTES } from "../helpers/quotes.js";
import { connectionRow, serverRow } from "../helpers/servers.js";

restoreConnectorsAfterEach();

const A = "test-cred-A-0123456789abcdef";
const B = "test-cred-B-0123456789abcdef";
const C = "test-cred-C-0123456789abcdef";
/** Two credentials JSON text holds only escaped: each has a quote, a backslash, a slash, a newline, characters outside ASCII and ones HTML-safe JSON escapes. */
const ESCAPED_A = 'test-cred-E "quoted" back\\slash a/b\nline é😀 <b>&\u2028 0123456789abcdef';
const ESCAPED_B = 'test-cred-F "quoted" back\\slash a/b\nline ü😀 <b>&\u2028 fedcba9876543210';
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
async function logged(work: () => Promise<unknown>): Promise<{ text: string; lines: JsonObject[] }> {
  const chunks: string[] = [];
  const reported: string[] = [];
  const { write } = logWriter;
  const { exception, log } = sentryCapture;
  logWriter.write = (chunk) => {
    chunks.push(chunk);
  };
  sentryCapture.exception = (level, message, fields, error) => {
    reported.push([level, message, JSON.stringify(fields), error?.name ?? "", error?.stack ?? ""].join(" "));
  };
  sentryCapture.log = (level, message, attributes) => {
    reported.push([level, message, JSON.stringify(attributes)].join(" "));
  };
  try {
    await work();
  } finally {
    logWriter.write = write;
    sentryCapture.exception = exception;
    sentryCapture.log = log;
  }
  return {
    text: [...chunks, ...reported].join("\n"),
    lines: chunks.map(parseJsonObjectOrFail),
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

/** `value` as JSON text that escapes every slash and every character outside ASCII, with `hex` writing a code's digits. */
function asciiJson(value: unknown, hex: (digits: string) => string = (digits) => digits): string {
  return JSON.stringify(value)
    .replaceAll("/", "\\/")
    .replace(/[\u007f-\uffff]/g, (char) => `\\u${hex(char.charCodeAt(0).toString(16).padStart(4, "0"))}`);
}

/** `value` as the HTML-safe JSON text Go's encoding/json writes, with `hex` writing a code's digits. */
function htmlSafeJson(value: unknown, hex: (digits: string) => string = (digits) => digits): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${hex(char.charCodeAt(0).toString(16).padStart(4, "0"))}`,
  );
}

/** The ways a connector writes a value as JSON text. */
const JSON_WRITERS: Array<{ name: string; write: (value: unknown) => string }> = [
  { name: "as JSON.stringify does", write: (value) => JSON.stringify(value) },
  { name: "in ASCII with lower-case escapes", write: (value) => asciiJson(value) },
  { name: "in ASCII with upper-case escapes", write: (value) => asciiJson(value, (digits) => digits.toUpperCase()) },
  { name: "HTML-safe with lower-case escapes", write: (value) => htmlSafeJson(value) },
  { name: "HTML-safe with upper-case escapes", write: (value) => htmlSafeJson(value, (digits) => digits.toUpperCase()) },
];

/** Fails when `text` holds 16 characters in a row of an escape-requiring credential, as it is or escaped in JSON. */
function assertNoEscapedCredential(text: string): void {
  for (const secret of [ESCAPED_A, ESCAPED_B]) {
    for (const form of [secret, ...JSON_WRITERS.map(({ write }) => write(secret).slice(1, -1))]) {
      for (let start = 0; start + 16 <= form.length; start += 1) {
        assert.ok(!text.includes(form.slice(start, start + 16)), `a fragment of a credential at ${start} in ${text}`);
      }
    }
  }
}

/** Every key and every string in `value`, at every depth. */
function stringsIn(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  return typeof value === "object" && value !== null ? [...Object.keys(value), ...Object.values(value).flatMap(stringsIn)] : [];
}

/** `error` with a name that holds the credentials A and B. */
function namedForCredentials<T extends Error>(error: T): T {
  error.name = `Leak ${A} ${B}`;
  return error;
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

/** A credential with whitespace inside it, so the clip of an error's text can end between its words. */
const SPACED = "synthetic-first-part second-part";

const CLIPPED_BODIES = [
  { name: "a credential the clip would split", body: `${"safe ".repeat(35)}${SPACED}`, said: "safe ".repeat(35).trimEnd() },
  {
    name: "a credential across character 200 whose mark fits",
    body: `${"safe ".repeat(34)}${SPACED}`,
    said: `${"safe ".repeat(34)}[REDACTED:mcp_conn_1_used_1]`,
  },
  { name: "whitespace before its text", body: `\n \t${"safe ".repeat(35)}${SPACED}\n`, said: "safe ".repeat(35).trimEnd() },
  { name: "a word across character 200", body: `${"safe ".repeat(38)}uninterrupted again`, said: "safe ".repeat(38).trimEnd() },
  { name: "only whitespace", body: " \n ", said: "a body that is not JSON" },
];

for (const { name, body, said } of CLIPPED_BODIES) {
  test(`a failed call whose body is not JSON and holds ${name} is redacted before it is clipped`, async () => {
    const server = storedServer();
    const login = storedLogin(SPACED);
    fixture.answer = () => ({ status: 500, text: body });
    const error = await rejection(pool.call(login, server, SEARCH));
    assert.ok(error instanceof McpError && error.status === 500);
    assert.doesNotMatch(inspect(error, { showHidden: true }), /synthetic|first-part|second-part/);
    assert.equal(error.message, `mcp 500: ${said}`);

    const shown = await rejection(operatorCall(login, server));
    assert.ok(shown instanceof OperatorCallError && shown.status === 502);
    assert.equal(shown.message, `notion call failed: mcp 500: ${said}`);
  });
}

test("a reply that is not JSON to a check, a description or a listing fails with its status and none of its body", async () => {
  const server = storedServer();
  const login = storedLogin(A);
  pool.endpointFetch = async () => new Response(`upstream down for ${A}`, { status: 500 });
  for (const work of [
    () => pool.validate(server, { access_token: A }),
    () => pool.describeEndpoint(login, server),
    () => pool.syncTools(login, server, { force: true }),
  ]) {
    const error = await rejection(work());
    assert.ok(error instanceof McpError && error.status === 500);
    assert.equal(error.message, "mcp 500: a body that is not JSON");
    assert.doesNotMatch(inspect(error, { showHidden: true }), /test-cred|upstream/);
  }
});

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

/** An agent's generation that calls the Notion login `login` once: its tool record, everything it kept or published, and its log. */
async function agentCall(login: McpConnectionRow) {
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
  storedServer();
  const login = storedLogin(A);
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

/** Runs a Notion call on a login whose first credential, `first`, the connector refuses, so `answer` runs with `second`. */
function runRenewedNotionCall(first: string, second: string, answer: () => string): void {
  fixture.issues = [second];
  runNotionCall(async (_name, _args, { access_token = "" }) => {
    if (access_token === first) {
      throw new ConnectorError("expired", 401);
    }
    assert.equal(access_token, second);
    return answer();
  });
}

test("an error named for a credential is rethrown and logged under a fixed class", async () => {
  const server = storedServer();
  const login = storedLogin(A);
  runRenewedNotionCall(A, B, () => {
    throw namedForCredentials(new Error(`down for ${A} ${B}`));
  });
  let error = new Error("the call did not fail");
  const { text, lines } = await logged(async () => {
    error = await rejection(pool.call(login, server, SEARCH));
  });
  assert.ok(error instanceof McpCallError);
  assert.equal(error.name, "Error");
  assert.match(error.message, /^down for \[REDACTED:/);
  assertNoCredential(`${error.name} ${error.message} ${String(error)} ${error.stack} ${text}`);
  assert.deepEqual(lines.map((line) => [line.operation, line.error_type]), [["mcp.call", "Error"]]);
});

const ERROR_CLASSES = [
  { thrown: () => new McpError("no", 500), name: "McpError", kind: McpError, status: 500, level: "error" },
  { thrown: () => new McpError("no", 422), name: "McpError", kind: McpError, status: 422, level: "warn" },
  { thrown: () => new McpSessionGoneError(404), name: "McpSessionGoneError", kind: McpSessionGoneError, status: 404, level: "warn" },
  { thrown: () => new McpDisconnectedError("no"), name: "McpDisconnectedError", kind: McpDisconnectedError, status: undefined, level: "warn" },
  { thrown: () => new ConnectorError("no", 503), name: "McpError", kind: McpError, status: 503, level: "error" },
  { thrown: () => new McpCallError("TypeError", "no"), name: "TypeError", kind: McpCallError, status: undefined, level: "error" },
  { thrown: () => new OAuthReauthError("no"), name: "OAuthReauthError", kind: McpCallError, status: undefined, level: "error" },
  { thrown: () => new OAuthUnsupportedError("no"), name: "OAuthUnsupportedError", kind: McpCallError, status: undefined, level: "error" },
  { thrown: () => new OAuthError("no"), name: "OAuthError", kind: McpCallError, status: undefined, level: "error" },
  { thrown: () => new GithubError("no", 500), name: "GithubError", kind: McpCallError, status: undefined, level: "error" },
  { thrown: () => new AgentFileError("no"), name: "AgentFileError", kind: McpCallError, status: undefined, level: "error" },
  { thrown: () => new ToolArgumentError("no"), name: "ToolArgumentError", kind: McpCallError, status: undefined, level: "error" },
  { thrown: () => new SyntaxError("no"), name: "SyntaxError", kind: McpCallError, status: undefined, level: "error" },
  { thrown: () => new TypeError("no"), name: "TypeError", kind: McpCallError, status: undefined, level: "error" },
  { thrown: () => new RangeError("no"), name: "RangeError", kind: McpCallError, status: undefined, level: "error" },
];

for (const { thrown, name, kind, status, level } of ERROR_CLASSES) {
  test(`a ${thrown().constructor.name} (${status ?? "no status"}) named for a credential keeps its class, status and level`, async () => {
    const server = storedServer();
    const login = storedLogin(A);
    runNotionCall(async () => {
      throw namedForCredentials(thrown());
    });
    let error = new Error("the call did not fail");
    const { text, lines } = await logged(async () => {
      error = await rejection(pool.call(login, server, SEARCH));
    });
    assert.ok(error instanceof kind);
    assert.equal(error.name, name);
    assert.equal(error instanceof McpError ? (error.status ?? undefined) : undefined, status);
    assertNoCredential(`${String(error)} ${error.stack} ${text}`);
    assert.deepEqual(lines.map((line) => [line.level, line.error_type, line.status]), [[level, name, status]]);
  });
}

test("an aborted and a timed out request are logged as such, and another DOMException as an error", async () => {
  const server = storedServer();
  const login = storedLogin(A);
  const cases = [
    { thrown: new DOMException("no", "AbortError"), name: "AbortError" },
    { thrown: new DOMException("no", "TimeoutError"), name: "TimeoutError" },
    { thrown: new DOMException("no", `Leak ${A}`), name: "Error" },
  ];
  for (const { thrown, name } of cases) {
    runNotionCall(async () => {
      throw thrown;
    });
    const { text, lines } = await logged(async () => {
      assert.equal((await rejection(pool.call(login, server, SEARCH))).name, name);
    });
    assertNoCredential(text);
    assert.equal(lines[0]?.error_type, name);
  }
});

test("a login that cannot be read again is logged under a fixed class when its error is named for a credential", async () => {
  const server = storedServer();
  const login = storedLogin(A);
  fixture.answer = () => {
    database.getMcpConnection = async () => {
      throw namedForCredentials(new Error("terminated"));
    };
    return { status: 200, text: "pong" };
  };
  let error = new Error("the call did not fail");
  const { text, lines } = await logged(async () => {
    error = await rejection(pool.call(login, server, SEARCH));
  });
  assert.ok(error instanceof McpError && error.status === 502);
  assert.match(error.message, WITHHELD);
  assertNoCredential(`${String(error)} ${error.stack} ${text}`);
  assert.deepEqual(lines.map((line) => [line.operation, line.error_type]), [["mcp.redact", "Error"]]);
});

test("an agent's call that fails with an error named for a credential is logged under a fixed class", async () => {
  storedServer();
  const login = storedLogin(A);
  runRenewedNotionCall(A, B, () => {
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

for (const { name, write } of JSON_WRITERS) {
  test(`a result and an error that write a credential ${name} show none of it, before or after they are parsed`, async () => {
    const server = storedServer();
    const page = { title: "Roadmap", [ESCAPED_A]: 1, seen: [`${ESCAPED_A} and ${ESCAPED_B}`] };
    runRenewedNotionCall(ESCAPED_A, ESCAPED_B, () => write({ ...page, inner: write(page) }));
    const result = await pool.call(storedLogin(ESCAPED_A), server, SEARCH);
    assertNoEscapedCredential(result);
    const parsed = parseJsonObjectOrFail(result);
    assert.equal(parsed.title, "Roadmap");
    assertNoEscapedCredential(stringsIn(parsed).join("\n"));
    assert.ok(typeof parsed.inner === "string");
    const inner = parseJsonObjectOrFail(parsed.inner);
    assert.equal(inner.title, "Roadmap");
    assertNoEscapedCredential(stringsIn(inner).join("\n"));

    runRenewedNotionCall(ESCAPED_A, ESCAPED_B, () => {
      throw new ConnectorError(`refused ${write(page)}`, 500);
    });
    const error = await rejection(pool.call(storedLogin(ESCAPED_A), server, SEARCH));
    assert.match(error.message, /^refused \{"title":"Roadmap"/);
    assertNoEscapedCredential(`${error.message} ${error.stack}`);
  });
}

/** Runs the Quotes State hook on a login whose first credential, `first`, it refuses, so `read` gets `second`. */
function renewedState(read: (token: string) => unknown, first = A, second = B) {
  const server = storedServer("quotes");
  fixture.issues = [second];
  runConnectors(
    WITH_QUOTES.withAdapter("quotes", {
      state: async ({ access_token = "" }) => {
        if (access_token === first) {
          throw new ConnectorError("expired", 401);
        }
        return read(access_token);
      },
    }),
  );
  return pool.state([{ connection: storedLogin(first, { server: "mcp_quotes" }), server }]);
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

test("a State hook that throws an error named for a credential is logged under a fixed class", async () => {
  const { text, lines } = await logged(async () => {
    const state = await renewedState(() => {
      throw namedForCredentials(new Error("down"));
    });
    assert.deepEqual(state, { quotes: { unavailable: "state hook failed" } });
  });
  assertNoCredential(text);
  assert.equal(lines.find((item) => item.operation === "mcp.state")?.error_type, "Error");
});

class StateHookError extends Error {
  override name = "StateHookError";
}

const THROWN_BY_HOOKS = [
  { name: "an error named for the pool's State hook", thrown: new StateHookError(`injected ${A}`), error_type: "Error" },
  { name: "an error in the words of a pool reason", thrown: new StateHookError("value is not JSON"), error_type: "Error" },
  { name: "an McpError", thrown: new McpError(`injected ${A}`, 500), error_type: "McpError" },
  { name: "an object shaped as an outcome", thrown: { kind: "unavailable", reason: `injected ${A}`, message: `injected ${A}` }, error_type: "Error" },
  { name: "a string", thrown: `injected ${A}`, error_type: "Error" },
];

for (const { name, thrown, error_type } of THROWN_BY_HOOKS) {
  test(`a State hook that throws ${name} is a failed hook, with none of its text in State or the logs`, async () => {
    const { text, lines } = await logged(async () => {
      const state = await renewedState(() => {
        throw thrown;
      });
      assert.deepEqual(state, { quotes: { unavailable: "state hook failed" } });
    });
    assertNoCredential(text);
    assert.doesNotMatch(text, /injected|value is not JSON/);
    assert.deepEqual(
      lines.filter((line) => line.operation === "mcp.state").map((line) => [line.message, line.error_type, line.connection_id]),
      [["connector state quotes: state hook failed", error_type, "conn_1"]],
    );
  });
}

test("a State value JSON cannot write is unavailable, and logged with no error class", async () => {
  const cycle: { note: string; self?: object } = { note: `injected ${A}` };
  cycle.self = cycle;
  for (const value of [1n, cycle, () => 1]) {
    const { text, lines } = await logged(async () => {
      assert.deepEqual(await renewedState(() => value), { quotes: { unavailable: "value is not JSON" } });
    });
    assertNoCredential(text);
    const line = lines.find((item) => item.operation === "mcp.state");
    assert.deepEqual([line?.message, line?.error_type], ["connector state quotes: value is not JSON", null]);
  }
});

test("a State value JSON writes as null leaves its key out", async () => {
  assert.deepEqual(await renewedState(() => Number.NaN), {});
});

test("a nested State value is redacted in its strings and keys, and keeps its other values and their types", async () => {
  const state = await renewedState(
    (token) => ({
      price: 3200.5,
      open: true,
      closed: false,
      none: null,
      at: new Date(0),
      rows: [1, { [token]: { note: `held by ${ESCAPED_A} and ${token}`, count: 2 } }, [null, "safe é/\n"]],
      [ESCAPED_A]: "first",
      [JSON.stringify(ESCAPED_A).slice(1, -1)]: "second",
      text: asciiJson({ token }),
    }),
    ESCAPED_A,
    ESCAPED_B,
  );
  assertNoEscapedCredential([JSON.stringify(state), ...stringsIn(state)].join("\n"));
  const renewed = stringsIn(state).find((text) => /^\[REDACTED:mcp_conn_1_used_\d\]$/.test(text));
  assert.ok(renewed);
  assert.deepEqual(state, {
    quotes: {
      price: 3200.5,
      open: true,
      closed: false,
      none: null,
      at: "1970-01-01T00:00:00.000Z",
      rows: [1, { [renewed]: { note: `held by [REDACTED:access_token] and ${renewed}`, count: 2 } }, [null, "safe é/\n"]],
      "[REDACTED:access_token]": "first",
      "[REDACTED:access_token]#2": "second",
      text: `{"token":"${renewed}"}`,
    },
  });
});

test("a State number that holds a credential is redacted, and any other number stays one", async () => {
  const state = await renewedState(() => ({ pin: 12345678, price: 3200.5 }), "12345678");
  assert.deepEqual(state, { quotes: { pin: "[REDACTED:access_token]", price: 3200.5 } });
});

test("a State value's byte limit is held against its redacted text", async () => {
  const fits = Array.from({ length: 700 }, () => ESCAPED_A);
  assert.ok(Buffer.byteLength(JSON.stringify(fits)) > STATE_MAX_BYTES);
  const redacted = await renewedState(() => fits, ESCAPED_A, ESCAPED_B);
  assert.deepEqual(redacted, { quotes: fits.map(() => "[REDACTED:access_token]") });
  const over = await renewedState(() => [ESCAPED_A, "x".repeat(STATE_MAX_BYTES)], ESCAPED_A, ESCAPED_B);
  assert.deepEqual(over, { quotes: { unavailable: `value exceeds ${STATE_MAX_BYTES} bytes` } });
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

for (const { name, write } of JSON_WRITERS) {
  test(`the Builder's workspace search parses no credential out of a result that writes it ${name}`, async () => {
    storedServer();
    const results = { results: [{ id: "pg_1", object: "page", title: "Roadmap", snippet: `seen ${ESCAPED_A} ${ESCAPED_B}` }] };
    const note = { note: `nothing for ${ESCAPED_A} ${ESCAPED_B}` };
    const inContent = (text: string) => write({ content: [{ type: "text", text }] });
    for (const [found, empty] of [
      [write(results), write(note)],
      [inContent(write(results)), inContent(write(note))],
    ] as const) {
      storedLogin(ESCAPED_A);
      runRenewedNotionCall(ESCAPED_A, ESCAPED_B, () => found);
      const search = await builderSearch();
      assert.equal(search.hits[0]?.title, "Roadmap");
      assert.match(search.hits[0]?.snippet ?? "", /^seen \[REDACTED:\S+\] \[REDACTED:\S+\]$/);
      assertNoEscapedCredential([JSON.stringify(search), ...stringsIn(search)].join("\n"));

      storedLogin(ESCAPED_A);
      runRenewedNotionCall(ESCAPED_A, ESCAPED_B, () => empty);
      const excerpt = await builderSearch();
      assert.match(excerpt.raw_excerpt ?? "", /nothing for \[REDACTED:/);
      assertNoEscapedCredential([JSON.stringify(excerpt), ...stringsIn(excerpt)].join("\n"));
    }
  });

  test(`the Builder redacts a stored credential the pool answers with, written ${name}`, async () => {
    storedServer();
    storedLogin(ESCAPED_A);
    pool.call = async () => write({ results: [{ id: "pg_1", title: "Roadmap", snippet: ESCAPED_A }] });
    const [hit] = (await builderSearch()).hits;
    assert.deepEqual([hit?.title, hit?.snippet], ["Roadmap", "[REDACTED:mcp_conn_1_access_token]"]);
  });
}
