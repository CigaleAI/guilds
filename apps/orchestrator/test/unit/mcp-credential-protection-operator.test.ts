import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { inspect } from "node:util";
import type { LoadedConnector } from "../../src/connectors/servers.js";
import type { McpConnectionRow } from "../../src/db/mcp.js";
import { McpDisconnectedError, McpError } from "../../src/mcp/errors.js";
import { callOwnedConnectionTool, OPERATOR_TOOL_RESULT_MAX_BYTES, OperatorCallError } from "../../src/mcp/operator-call.js";
import { McpPool } from "../../src/mcp/pool.js";
import { CALL_TOOL_TIMEOUT_MS } from "../../src/mcp/session.js";
import { proxyFetch } from "../../src/net/http.js";
import {
  A,
  B,
  FUTURE,
  REFRESH,
  SEARCH,
  WITHHELD,
  assertNoCredential,
  logged,
  rejection,
  storedLogin,
  storedServer,
} from "../helpers/credential-protection.js";
import { HEX_MASTER_KEY } from "../helpers/env.js";
import { MemoryMcpDatabase } from "../helpers/mcp-database.js";
import { startRenewingMcpFixture, type RenewingMcpFixture } from "../helpers/mcp-fixture.js";
import { connectionRow } from "../helpers/servers.js";

const C = "test-cred-C-0123456789abcdef";
const PAST = "2026-01-01T00:00:00.000Z";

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

function operatorCall(connection: McpConnectionRow, server: LoadedConnector) {
  return callOwnedConnectionTool({ mcp: pool, connection, server, tool: "search", arguments: {} });
}

const RENEWALS = [
  { name: "expired before it was sent", expiresAt: PAST, refused: [], called: [B] },
  { name: "refused with a 401", expiresAt: FUTURE, refused: [A], called: [A, B] },
];

for (const renewal of RENEWALS) {
  test(`an operator's call whose login was ${renewal.name} shows neither credential`, async () => {
    const server = storedServer(database, fixture.url);
    fixture.issues = [B];
    fixture.refused = new Set(renewal.refused);
    fixture.answer = () => ({ status: 200, text: `roadmap ${A} ${B} ${REFRESH} done` });
    const result = await operatorCall(storedLogin(database, A, { expiresAt: renewal.expiresAt }), server);
    assert.match(result.content, /^roadmap (\[REDACTED:mcp_conn_1_used_\d\] ){3}done$/);
    assert.equal(result.truncated, false);
    assert.deepEqual(fixture.called, renewal.called, "one retry after a 401, none otherwise");
  });

  test(`an operator's failed call whose login was ${renewal.name} shows neither credential`, async () => {
    const server = storedServer(database, fixture.url);
    fixture.issues = [B];
    fixture.refused = new Set(renewal.refused);
    fixture.answer = () => ({ status: 500, text: `upstream down for ${A} ${B}` });
    const login = storedLogin(database, A, { expiresAt: renewal.expiresAt });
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
    const server = storedServer(database, fixture.url);
    const login = storedLogin(database, SPACED);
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
  const server = storedServer(database, fixture.url);
  const login = storedLogin(database, A);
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
  const server = storedServer(database, fixture.url);
  const login = storedLogin(database, A);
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
      const server = storedServer(database, fixture.url);
      const login = storedLogin(database, A);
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

test("credentials of a pooled session, a retry and another call's rotation do not survive the byte cap", async () => {
  const server = storedServer(database, fixture.url);
  await pool.call(storedLogin(database, A), server, SEARCH);
  fixture.called = [];
  fixture.issues = [B];
  fixture.refused = new Set([A]);
  const words = "ordinary ".repeat(Math.floor((OPERATOR_TOOL_RESULT_MAX_BYTES - 200) / 9));
  fixture.answer = () => {
    storedLogin(database, C);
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

test("a login whose renewal is refused is a disconnected error, and an operator's 403 a rejected key", async () => {
  const server = storedServer(database, fixture.url);
  const error = await rejection(pool.call(storedLogin(database, A, { expiresAt: PAST }), server, SEARCH));
  assert.ok(error instanceof McpDisconnectedError);
  assert.deepEqual(database.saved, ["conn_1:disconnected"]);
  fixture.answer = () => ({ status: 403, text: `denied ${A}` });
  const denied = await rejection(operatorCall(storedLogin(database, A), server));
  assert.ok(denied instanceof OperatorCallError && denied.status === 422);
  assert.equal(denied.message, "api key was rejected");
});
