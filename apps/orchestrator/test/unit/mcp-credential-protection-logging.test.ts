import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ConnectorError } from "../../src/connectors/types.js";
import { GithubError } from "../../src/github/index.js";
import { AgentFileError } from "../../src/lib/agent-file.js";
import {
  McpCallError,
  McpDisconnectedError,
  McpError,
  McpLoginReplacedError,
  McpRpcError,
  McpSessionGoneError,
} from "../../src/mcp/errors.js";
import { McpPool } from "../../src/mcp/pool.js";
import { CALL_TOOL_TIMEOUT_MS } from "../../src/mcp/session.js";
import { proxyFetch } from "../../src/net/http.js";
import { OAuthError, OAuthReauthError, OAuthUnsupportedError } from "../../src/oauth/index.js";
import { ToolArgumentError } from "../../src/toolbox/errors.js";
import {
  A,
  B,
  SEARCH,
  WITHHELD,
  assertNoCredential,
  logged,
  namedForCredentials,
  rejection,
  runNotionCall,
  runRenewedNotionCall,
  storedLogin,
  storedServer,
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

test("a connector's exception is logged by its class, status and login, with none of its contents", async () => {
  const server = storedServer(database, fixture.url);
  const login = storedLogin(database, A);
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
  const server = storedServer(database, fixture.url);
  runNotionCall(async () => String(JSON.parse(`${B} is not JSON`)));
  const error = await rejection(pool.call(storedLogin(database, A), server, SEARCH));
  assert.ok(error instanceof McpCallError);
  assert.equal(error.name, "SyntaxError");
  assert.equal(error.message, "a reply could not be parsed");
});

test("an error named for a credential is rethrown and logged under a fixed class", async () => {
  const server = storedServer(database, fixture.url);
  const login = storedLogin(database, A);
  runRenewedNotionCall(fixture, A, B, () => {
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
  { thrown: () => new McpLoginReplacedError(), name: "McpLoginReplacedError", kind: McpLoginReplacedError, status: 409, level: "warn" },
  { thrown: () => new McpRpcError(-32603, "no"), name: "McpRpcError", kind: McpRpcError, status: undefined, level: "error" },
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
    const server = storedServer(database, fixture.url);
    const login = storedLogin(database, A);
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
  const server = storedServer(database, fixture.url);
  const login = storedLogin(database, A);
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
  const server = storedServer(database, fixture.url);
  const login = storedLogin(database, A);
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
