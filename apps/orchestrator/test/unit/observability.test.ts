import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { encryptPayload } from "../../src/credentials/crypto.js";
import { registerErrorHandler } from "../../src/http/error-handler.js";
import { HttpError, validationHttp } from "../../src/http/errors.js";
import { registerClientErrorRoute } from "../../src/observability/client-errors.js";
import {
  fastifyRequestIdOptions,
  registerHttpObservability,
} from "../../src/observability/http.js";
import { LOG_KEYS, logWriter, writeLog } from "../../src/observability/log.js";
import { sentryCapture } from "../../src/observability/sentry.js";
import { McpCallError, McpDisconnectedError, McpError, McpRpcError } from "../../src/mcp/errors.js";
import { McpPool, OPERATOR_CALLER } from "../../src/mcp/pool.js";
import { HEX_MASTER_KEY } from "../helpers/env.js";
import { serverRow } from "../helpers/servers.js";
import { connectionRow } from "../helpers/servers.js";
import { MemoryMcpDatabase } from "../helpers/mcp-database.js";

function captureStdout(run: () => Promise<void> | void): Promise<{
  lines: Record<string, unknown>[];
  sentry: unknown[][];
}> {
  const chunks: string[] = [];
  const sentry: unknown[][] = [];
  const originalWrite = logWriter.write;
  const originalCapture = sentryCapture.exception;
  logWriter.write = (chunk: string) => {
    chunks.push(chunk);
  };
  sentryCapture.exception = ((...args) => {
    sentry.push(args);
  }) as typeof sentryCapture.exception;
  return Promise.resolve()
    .then(() => run())
    .finally(() => {
      logWriter.write = originalWrite;
      sentryCapture.exception = originalCapture;
    })
    .then(() => ({
      lines: chunks
        .join("")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("{"))
        .flatMap((line) => {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            return typeof parsed.level === "string" ? [parsed] : [];
          } catch {
            return [];
          }
        }),
      sentry,
    }));
}

async function testApp() {
  const app = Fastify({
    logger: false,
    ...fastifyRequestIdOptions(),
    // As `buildApp` does: a route's schema refuses a value of the wrong type, with a 422.
    ajv: { customOptions: { coerceTypes: false, verbose: true } },
    schemaErrorFormatter: validationHttp,
  });
  registerHttpObservability(app);
  registerErrorHandler(app);
  registerClientErrorRoute(app);
  app.get("/boom", async () => {
    throw new Error("kaboom");
  });
  app.get("/fail", async () => {
    throw new HttpError(500, "store exploded");
  });
  app.get("/missing", async () => {
    throw new HttpError(404, "agent not found");
  });
  return app;
}

test("HTTP 500s are logged with request correlation", async () => {
  const app = await testApp();
  try {
    const captured = await captureStdout(async () => {
      const response = await app.inject({
        method: "GET",
        url: "/boom",
        headers: { "x-request-id": "req-test-1" },
      });
      assert.equal(response.statusCode, 500);
      assert.equal(response.headers["x-request-id"], "req-test-1");
      assert.equal(response.headers["x-frame-options"], "SAMEORIGIN");
      assert.deepEqual(response.json(), { detail: "kaboom" });
    });
    const errorLine = captured.lines.find((line) => line.operation === "http.request");
    assert.ok(errorLine);
    assert.deepEqual(Object.keys(errorLine).slice(0, LOG_KEYS.length), [...LOG_KEYS]);
    assert.equal(errorLine.level, "error");
    assert.equal(errorLine.source, "backend");
    assert.equal(errorLine.request_id, "req-test-1");
    assert.equal(errorLine.method, "GET");
    assert.equal(errorLine.path, "/boom");
    assert.equal(errorLine.status, 500);
    assert.equal(errorLine.message, "kaboom");
    assert.equal(captured.sentry.length, 1);
    assert.equal(captured.sentry[0]?.[0], "error");
    assert.equal(captured.sentry[0]?.[1], "kaboom");
  } finally {
    await app.close();
  }
});

test("HttpError 500 is logged with request correlation", async () => {
  const app = await testApp();
  try {
    const captured = await captureStdout(async () => {
      const response = await app.inject({
        method: "GET",
        url: "/fail",
        headers: { "x-request-id": "req-test-500" },
      });
      assert.equal(response.statusCode, 500);
      assert.deepEqual(response.json(), { detail: "store exploded" });
    });
    const errorLine = captured.lines.find((line) => line.operation === "http.request");
    assert.ok(errorLine);
    assert.equal(errorLine.level, "error");
    assert.equal(errorLine.source, "backend");
    assert.equal(errorLine.request_id, "req-test-500");
    assert.equal(errorLine.path, "/fail");
    assert.equal(errorLine.status, 500);
    assert.equal(errorLine.message, "store exploded");
    assert.equal(captured.sentry.length, 1);
  } finally {
    await app.close();
  }
});

test("expected HttpError 4xx is not logged", async () => {
  const app = await testApp();
  try {
    const captured = await captureStdout(async () => {
      const response = await app.inject({ method: "GET", url: "/missing" });
      assert.equal(response.statusCode, 404);
      assert.deepEqual(response.json(), { detail: "agent not found" });
    });
    assert.equal(captured.lines.some((line) => line.operation === "http.request"), false);
    assert.equal(captured.sentry.length, 0);
  } finally {
    await app.close();
  }
});

test("client errors are ingested as frontend stdout logs", async () => {
  const app = await testApp();
  try {
    const captured = await captureStdout(async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/client-errors",
        headers: { "x-request-id": "req-client-1" },
        payload: {
          kind: "onerror",
          message: "ui exploded",
          stack: "Error: ui exploded\n    at render",
          href: "https://example.test/#/builder/abc",
          request_id: "req-client-1",
        },
      });
      assert.equal(response.statusCode, 204);
    });
    const errorLine = captured.lines.find((line) => line.operation === "client.error");
    assert.ok(errorLine);
    assert.equal(errorLine.level, "error");
    assert.equal(errorLine.source, "frontend");
    assert.equal(errorLine.request_id, "req-client-1");
    assert.equal(errorLine.path, "/#/builder/abc");
    assert.equal(errorLine.message, "ui exploded");
    assert.equal(errorLine.error_type, "client.onerror");
    assert.equal(captured.sentry.length, 1);
    assert.equal((captured.sentry[0]?.[2] as { source?: string }).source, "frontend");
  } finally {
    await app.close();
  }
});

test("a client error body that is not a report is refused and not logged", async () => {
  const app = await testApp();
  try {
    const captured = await captureStdout(async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/client-errors",
        payload: { kind: "onerror", message: 42 },
      });
      assert.equal(response.statusCode, 422);
    });
    assert.equal(captured.lines.some((line) => line.operation === "client.error"), false);
    assert.equal(captured.sentry.length, 0);
  } finally {
    await app.close();
  }
});

test("MCP disconnected calls log at warn and rethrow", async () => {
  const pool = new McpPool(new MemoryMcpDatabase());
  const captured = await captureStdout(async () => {
    await assert.rejects(
      () =>
        pool.call(
          connectionRow({ id: "conn_1", status: "disconnected" }),
          serverRow("notion"),
          { tool: "search", arguments: {}, caller: OPERATOR_CALLER },
        ),
      (error: unknown) => error instanceof McpDisconnectedError,
    );
  });
  const line = captured.lines.find((item) => item.operation === "mcp.call");
  assert.ok(line);
  assert.equal(line.level, "warn");
  assert.equal(line.source, "backend");
  assert.equal(line.error_type, "McpDisconnectedError");
  assert.equal(captured.sentry.length, 0);
});

const ECHOED_TOKEN = "synthetic-echoed-token";

/** The ways an endpoint's failed `tools/call` can echo a token, and the codes its log line keeps. */
const ECHOING_FAILURES = [
  {
    name: "a JSON-RPC error",
    reply: () => Response.json({ jsonrpc: "2.0", id: 2, error: { code: -32603, message: `bad token ${ECHOED_TOKEN}` } }),
    failure: McpRpcError,
    codes: { error_type: "McpRpcError", status: undefined, rpc_code: -32603 },
  },
  {
    name: "a body that is not JSON",
    reply: () => new Response(`bad token ${ECHOED_TOKEN}`, { status: 502 }),
    failure: McpError,
    codes: { error_type: "McpError", status: 502, rpc_code: undefined },
  },
  {
    name: "a request that throws",
    reply: () => {
      throw new TypeError(`cannot send ${ECHOED_TOKEN}`, { cause: new Error(ECHOED_TOKEN) });
    },
    failure: McpCallError,
    codes: { error_type: "TypeError", status: undefined, rpc_code: undefined },
  },
];

for (const { name, reply, failure, codes } of ECHOING_FAILURES) {
  for (const method of ["call", "callOnce"] as const) {
    test(`a failed ${method} logs its class and codes and none of the server's words: ${name}`, async () => {
      const database = new MemoryMcpDatabase();
      const server = serverRow("notion", { auth: "token" });
      process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
      const [ciphertext, nonce] = encryptPayload({ token: ECHOED_TOKEN });
      const connection = connectionRow({ id: "conn_1", mcp_server_id: server.id, ciphertext, nonce });
      database.servers = [server];
      database.connections = [connection];
      const pool = new McpPool(database);
      pool.endpointFetch = async (_url, init = {}) =>
        String(init.body).includes('"tools/call"') ? reply() : Response.json({ jsonrpc: "2.0", id: 1, result: {} });
      const call = { tool: "ping", arguments: {}, caller: OPERATOR_CALLER };
      const captured = await captureStdout(async () => {
        await assert.rejects(
          method === "call" ? pool.call(connection, server, call) : pool.callOnce({ ...call, connectionId: connection.id }),
          failure,
        );
      });
      const lines = captured.lines.filter((line) => line.operation === "mcp.call");
      assert.equal(lines.length, 1);
      const [line] = lines;
      assert.equal(line?.message, "a connector tool call failed");
      assert.equal(line?.connection_id, "conn_1");
      assert.equal(line?.traceback, null);
      assert.deepEqual({ error_type: line?.error_type, status: line?.status, rpc_code: line?.rpc_code }, codes);
      assert.doesNotMatch(JSON.stringify(captured.lines), new RegExp(ECHOED_TOKEN));
      assert.equal(captured.sentry.length, 1);
      assert.equal(captured.sentry[0]?.[3], null);
    });
  }
}

test("a line about one instance names it after its machine, and leaves it out when unset", async () => {
  const { lines } = await captureStdout(() => {
    writeLog("info", "instance detached", { agent_id: "a_1", machine_id: "mach_1", instance_id: "inst_2", operation: "instance.remove" });
    writeLog("info", "agent line", { agent_id: "a_1", machine_id: "mach_1" });
  });
  const [named, plain] = lines;
  assert.equal(named?.instance_id, "inst_2");
  const keys = Object.keys(named ?? {});
  assert.equal(keys.indexOf("instance_id"), keys.indexOf("machine_id") + 1);
  assert.equal("instance_id" in (plain ?? {}), false);
});
