import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ConnectorError } from "../../src/connectors/types.js";
import { McpError } from "../../src/mcp/errors.js";
import { McpPool, STATE_MAX_BYTES } from "../../src/mcp/pool.js";
import { CALL_TOOL_TIMEOUT_MS } from "../../src/mcp/session.js";
import { proxyFetch } from "../../src/net/http.js";
import {
  A,
  B,
  ESCAPED_A,
  ESCAPED_B,
  asciiJson,
  assertNoCredential,
  assertNoEscapedCredential,
  logged,
  namedForCredentials,
  storedLogin,
  storedServer,
  stringsIn,
} from "../helpers/credential-protection.js";
import { HEX_MASTER_KEY } from "../helpers/env.js";
import { restoreConnectorsAfterEach, runConnectors } from "../helpers/installed.js";
import { MemoryMcpDatabase } from "../helpers/mcp-database.js";
import { startRenewingMcpFixture, type RenewingMcpFixture } from "../helpers/mcp-fixture.js";
import { WITH_QUOTES } from "../helpers/quotes.js";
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

/** Runs the Quotes State hook on a login whose first credential, `first`, it refuses, so `read` gets `second`. */
function renewedState(read: (token: string) => unknown, first = A, second = B) {
  const server = storedServer(database, fixture.url, "quotes");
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
  return pool.state([{ connection: storedLogin(database, first, { server: "mcp_quotes" }), server }]);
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
  assert.deepEqual(await pool.state([{ connection: unreadable, server: storedServer(database, fixture.url, "quotes") }]), {
    quotes: { unavailable: "credentials could not be read" },
  });
});
