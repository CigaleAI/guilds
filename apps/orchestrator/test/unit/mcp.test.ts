import assert from "node:assert/strict";
import type { McpConnectionRow } from "../../src/db/mcp.js";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { CONNECTORS } from "../../src/connectors/index.js";
import { encryptPayload } from "../../src/credentials/crypto.js";
import { decodeMasterKey } from "../../src/config/index.js";
import { McpCallNotSentError, McpDisconnectedError, McpError, McpReplyBodyError, McpRpcError, McpSessionGoneError } from "../../src/mcp/errors.js";
import { mcpSchema, remoteConnectorTool } from "../../src/mcp/tools.js";
import type { ToolSchema } from "../../src/lib/tool-schema.js";
import { CatalogError, validateInputSchema } from "../../src/mcp/catalog.js";
import { CALL_TOOL_TIMEOUT_MS, McpSession, rpcPayload } from "../../src/mcp/session.js";
import { authHeaders } from "../../src/mcp/login-auth.js";
import { McpPool, OPERATOR_CALLER, relistTools, type ToolListing } from "../../src/mcp/pool.js";
import { isReadOnlyRemote } from "../../src/connectors/servers.js";
import { TOKEN_REFRESH_MS } from "../../src/github/tokens.js";
import { setInstanceKeys } from "../../src/instance/integrations.js";
import { HEX_MASTER_KEY, storeKeys } from "../helpers/env.js";
import { serverRow, connectionRow } from "../helpers/servers.js";
import type { RepositorySelection, Manifest } from "../../src/db/schema/index.js";
import { MemoryMcpDatabase, storedTool } from "../helpers/mcp-database.js";
import { restoreConnectorsAfterEach, runConnectors } from "../helpers/installed.js";
import { limitedPolicy } from "../helpers/policy.js";

restoreConnectorsAfterEach();

const KEY = decodeMasterKey(HEX_MASTER_KEY);

function connectionOf(token: string, extra: Partial<McpConnectionRow> = {}): McpConnectionRow {
  const [ciphertext, nonce] = encryptPayload({ token }, KEY);
  return connectionRow({ id: "conn_1", status: "connected", ciphertext, nonce, ...extra });
}


test("hosted MCP tool calls wait longer than adapter HTTP", () => {
  assert.equal(CALL_TOOL_TIMEOUT_MS, 90_000);
});

test("hosted MCP calls drop empty optional strings only", async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const seen: Array<Record<string, unknown>> = [];
  const db = new MemoryMcpDatabase();
  const pool = new McpPool(db);
  pool.session = async () =>
    ({
      async callTool(_name: string, arguments_: Record<string, unknown>) {
        seen.push(arguments_);
        return "ok";
      },
    }) as never;
  db.tools = [
    storedTool("conn_1", {
      remote_name: "generate_reply_options",
      namespaced_name: "cigale_generate_reply_options",
      description: "Draft replies",
      input_schema: {
        type: "object",
        properties: {
          tweetId: { type: "string" },
          agentId: { type: "string" },
          campaignId: { type: "string" },
          prompt: { type: "string" },
        },
        required: ["tweetId", "agentId"],
      },
    }),
  ];
  const result = await pool.call(
    connectionOf("tok"),
    serverRow("cigale", { auth: "token", config: { url: "https://api.cigale.ai/api/v1/public/mcp" } }),
    {
      tool: "generate_reply_options",
      arguments: {
        tweetId: "",
        agentId: "11111111-1111-1111-1111-111111111111",
        campaignId: "",
        prompt: "Reply",
      },
      caller: OPERATOR_CALLER,
    },
  );
  assert.equal(result, "ok");
  assert.deepEqual(seen, [
    {
      tweetId: "",
      agentId: "11111111-1111-1111-1111-111111111111",
      prompt: "Reply",
    },
  ]);
});

test("a call whose login's stored listing cannot be read fails and calls nothing", async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const seen: Array<Record<string, unknown>> = [];
  const db = new MemoryMcpDatabase();
  const unreadable = new Error("connection terminated");
  db.listMcpTools = async () => {
    throw unreadable;
  };
  const pool = new McpPool(db);
  pool.session = async () =>
    ({
      async callTool(_name: string, arguments_: Record<string, unknown>) {
        seen.push(arguments_);
        return "ok";
      },
    }) as never;
  await assert.rejects(
    pool.call(connectionOf("tok"), serverRow("cigale", { auth: "token", config: { url: "https://api.cigale.ai/mcp" } }), {
      tool: "generate_reply_options",
      arguments: { prompt: "" },
      caller: OPERATOR_CALLER,
    }),
    unreadable,
  );
  assert.deepEqual(seen, []);
});

test("relisting a login's tools answers the listing, or null when it fails", async () => {
  const listing = [
    {
      remote_name: "search",
      namespaced_name: "notion_search",
      description: "Search",
      input_schema: { type: "object" },
      read_only_hint: null,
      destructive_hint: null,
    },
  ];
  const asked: ToolListing[] = [];
  const listingPool = {
    syncTools: async (_connection: McpConnectionRow, _server: unknown, options: ToolListing = {}) => {
      asked.push(options);
      return listing;
    },
  };
  const server = serverRow("notion");
  assert.deepEqual(await relistTools(listingPool, connectionOf("tok"), server, { force: true }), listing);
  assert.deepEqual(asked, [{ force: true }]);
  const failing = {
    syncTools: async () => {
      throw new McpError("mcp 503", 503);
    },
  };
  assert.equal(await relistTools(failing, connectionOf("tok"), server, { force: true, validate: false }), null);
});

test("offered Cigale schema marks optional strings for omit", () => {
  const schema = mcpSchema({
    namespaced_name: "cigale_generate_reply_options",
    description: "Draft replies",
    input_schema: {
      type: "object",
      properties: {
        tweetId: { type: "string", minLength: 1 },
        agentId: { type: "string", format: "uuid" },
        campaignId: { type: "string", format: "uuid", description: "Campaign id (UUID)." },
        prompt: { type: "string", maxLength: 2000 },
      },
      required: ["tweetId", "agentId"],
      additionalProperties: false,
    },
  });
  const parameters = (schema.function as { parameters: Record<string, unknown> }).parameters;
  const properties = parameters.properties as {
    campaignId: Record<string, unknown>;
    prompt: Record<string, unknown>;
    agentId: Record<string, unknown>;
  };
  assert.equal("format" in properties.campaignId, false);
  assert.equal("additionalProperties" in parameters, false);
  assert.match(String(properties.campaignId.description), /Omit this key when unused/);
  assert.match(String(properties.prompt.description), /Omit this key when unused/);
  assert.equal("description" in properties.agentId, false);
});

test("an input schema that is not a JSON Schema at some depth is refused where it enters", () => {
  const nested = { type: "object", properties: { id: { type: "string", format: "uuid", required: true } } };
  assert.throws(
    () => validateInputSchema(nested),
    (error: unknown) => error instanceof CatalogError && /^input_schema /.test(error.message),
  );
  assert.deepEqual(validateInputSchema({ type: "object", properties: { any: true } }), {
    type: "object",
    properties: { any: true },
  });
});

test("mcpSchema drops format uuid from optional properties", () => {
  const schema = mcpSchema({
    namespaced_name: "cigale_generate_reply_options",
    description: "Draft replies",
    input_schema: {
      type: "object",
      properties: {
        tweetId: { type: "string" },
        agentId: { type: "string", format: "uuid" },
        campaignId: { type: "string", format: "uuid", description: "Optional campaign id" },
        seenAt: { type: "string", format: "date-time" },
        nested: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string", format: "uuid" },
          },
        },
        ids: {
          type: "array",
          items: { type: "string", format: "uuid" },
        },
      },
      required: ["tweetId", "agentId"],
      additionalProperties: false,
    },
  });
  const parameters = (schema.function as { parameters: Record<string, unknown> }).parameters;
  const properties = parameters.properties as {
    agentId: Record<string, unknown>;
    campaignId: Record<string, unknown>;
    seenAt: Record<string, unknown>;
    nested: { required: string[]; properties: { id: Record<string, unknown> } };
    ids: { items: Record<string, unknown> };
  };
  assert.equal(properties.agentId.format, "uuid");
  assert.equal("format" in properties.campaignId, false);
  assert.equal(properties.campaignId.description, "Optional campaign id");
  assert.equal("format" in properties.seenAt, false);
  assert.equal("format" in properties.nested.properties.id, false);
  assert.deepEqual(properties.nested.required, ["id"]);
  assert.equal("format" in properties.ids.items, false);
  assert.deepEqual(parameters.required, ["tweetId", "agentId"]);
});

test("mcpSchema drops format on nullable required properties", () => {
  const schema = mcpSchema({
    namespaced_name: "cigale_generate_reply_options",
    description: "Draft replies",
    input_schema: {
      type: "object",
      properties: {
        tweetId: { type: "string" },
        campaignId: {
          anyOf: [{ type: "string", format: "uuid" }, { type: "null" }],
          description: "Optional campaign id",
        },
        window: {
          type: ["string", "null"],
          format: "date-time",
        },
      },
      required: ["tweetId", "campaignId", "window"],
    },
  });
  const properties = (
    schema.function as {
      parameters: {
        properties: {
          campaignId?: { anyOf: ToolSchema[] };
          window?: ToolSchema;
        };
      };
    }
  ).parameters.properties;
  assert.equal("format" in properties.campaignId!.anyOf[0]!, false);
  assert.equal("format" in properties.window!, false);
});

test("isReadOnlyRemote classifies tools Studio may proxy", () => {
  assert.equal(isReadOnlyRemote(serverRow("notion"), "notion-search", null), true);
  assert.equal(isReadOnlyRemote(serverRow("notion"), "notion-fetch", null), true);
  assert.equal(isReadOnlyRemote(serverRow("notion"), "notion-get-users", null), true);
  assert.equal(isReadOnlyRemote(serverRow("notion"), "notion-create-pages", null), false);
  assert.equal(isReadOnlyRemote(serverRow("notion"), "notion-update-page", null), false);
  assert.equal(isReadOnlyRemote(serverRow("notion"), "notion-move-pages", null), false);
  assert.equal(isReadOnlyRemote(serverRow("gmail"), "search_messages", null), true);
  assert.equal(isReadOnlyRemote(serverRow("gmail"), "send_message", null), false);
  assert.equal(isReadOnlyRemote(serverRow("drive"), "search_files", null), true);
  assert.equal(isReadOnlyRemote(serverRow("drive"), "read_file_content", null), true);
  assert.equal(isReadOnlyRemote(serverRow("drive"), "create_file", null), false);
  assert.equal(isReadOnlyRemote(serverRow("drive"), "copy_file", null), false);
  assert.equal(isReadOnlyRemote(serverRow("gmail"), "createDraft", null), false);
  assert.equal(isReadOnlyRemote(serverRow("gmail"), "trash_message", null), false);
  assert.equal(isReadOnlyRemote(serverRow("x"), "post", null), true);
  assert.equal(isReadOnlyRemote(serverRow("twitterapiio"), "replies", null), true);
  assert.equal(isReadOnlyRemote(serverRow("coingecko"), "search", null), true);
  assert.equal(isReadOnlyRemote(serverRow("wallet"), "get_balance", null), true);
  assert.equal(isReadOnlyRemote(serverRow("wallet"), "send", null), false);
  assert.equal(isReadOnlyRemote(serverRow("wallet"), "swap", null), false);
  assert.equal(isReadOnlyRemote(serverRow("wallet"), "uniswap_swap", null), false);
  assert.equal(isReadOnlyRemote(serverRow("opensea"), "search_collections", null), true);
  assert.equal(isReadOnlyRemote(serverRow("opensea"), "manage_wallets", null), false);
  assert.equal(isReadOnlyRemote(serverRow("etherscan"), "get_transaction", null), true);
  assert.equal(isReadOnlyRemote(serverRow("qonto"), "list_bank_accounts", null), true);
  assert.equal(isReadOnlyRemote(serverRow("qonto"), "list_missing_invoices", null), true);
  assert.equal(isReadOnlyRemote(serverRow("qonto"), "get_transaction", null), true);
  assert.equal(isReadOnlyRemote(serverRow("qonto"), "upload_invoice", null), false);
  assert.equal(isReadOnlyRemote(serverRow("github"), "push_files", null), false);
  assert.equal(isReadOnlyRemote(serverRow("github"), "merge_pull_request", null), false);
  assert.equal(isReadOnlyRemote(serverRow("github"), "actions_run_trigger", null), false);
  assert.equal(isReadOnlyRemote(serverRow("github"), "pull_request_read", null), true);
});

type Reply = { status: number; body: string; type?: string };

/**
 * An endpoint that opens session `s<n>` at each initialize, accepts its notification, and
 * answers each other request from `answer` with the session it carried. Records each method.
 */
function sessionEndpoint(answer: (method: string, session: string | undefined, n: number) => Reply) {
  const seen: string[] = [];
  let opened = 0;
  const fetchFn = async (_url: unknown, init: RequestInit = {}) => {
    const body = JSON.parse(String(init.body)) as { id?: number; method: string };
    const session = (init.headers as Record<string, string>)["Mcp-Session-Id"];
    seen.push(`${body.method}@${session ?? "-"}`);
    if (body.method === "initialize") {
      opened += 1;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
        status: 200,
        headers: { "content-type": "application/json", "mcp-session-id": `s${opened}` },
      });
    }
    const reply = body.method === "notifications/initialized" ? { status: 202, body: "" } : answer(body.method, session, opened);
    return new Response(reply.body, { status: reply.status, headers: { "content-type": reply.type ?? "application/json" } });
  };
  return { seen, fetchFn: fetchFn as never };
}

const OK_CALL: Reply = { status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "ok" }] } }) };

test("a session the server no longer knows starts over once, and the call goes through on the new one", async () => {
  const endpoint = sessionEndpoint((_method, session) =>
    session === "s1" ? { status: 400, body: "invalid session\n", type: "text/plain" } : OK_CALL,
  );
  const session = new McpSession("https://mcp.example.com/mcp", {}, endpoint.fetchFn);
  assert.equal(await session.callTool("ping", {}), "ok");
  assert.deepEqual(endpoint.seen, [
    "initialize@-",
    "notifications/initialized@s1",
    "tools/call@s1",
    "initialize@-",
    "notifications/initialized@s2",
    "tools/call@s2",
  ]);
});

test("a 404 on a session's request starts it over; a JSON-RPC 400 or a second refusal does not", async () => {
  const gone = sessionEndpoint((_method, session) => (session === "s1" ? { status: 404, body: "" } : OK_CALL));
  assert.equal(await new McpSession("https://mcp.example.com/mcp", {}, gone.fetchFn).callTool("ping", {}), "ok");

  const invalid = sessionEndpoint(() => ({
    status: 400,
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32602, message: "bad arguments" } }),
  }));
  await assert.rejects(
    new McpSession("https://mcp.example.com/mcp", {}, invalid.fetchFn).callTool("ping", {}),
    (error: unknown) => error instanceof McpError && error.status === 400,
  );
  assert.equal(invalid.seen.filter((method) => method.startsWith("tools/call")).length, 1);

  const always = sessionEndpoint(() => ({ status: 404, body: "" }));
  await assert.rejects(
    new McpSession("https://mcp.example.com/mcp", {}, always.fetchFn).callTool("ping", {}),
    (error: unknown) => error instanceof McpError && error.status === 404,
  );
  assert.equal(always.seen.filter((method) => method.startsWith("tools/call")).length, 2);
});

test("a call made once is not sent again when the server no longer knows its session", async () => {
  const gone = sessionEndpoint(() => ({ status: 404, body: "" }));
  await assert.rejects(new McpSession("https://mcp.example.com/mcp", {}, gone.fetchFn).callToolOnce("ping", {}), McpSessionGoneError);
  assert.deepEqual(gone.seen, ["initialize@-", "notifications/initialized@s1", "tools/call@s1"]);
});

test("a call made once answers its text and whether the server marked it as an error", async () => {
  const answerOf = (result: object) => {
    const endpoint = sessionEndpoint(() => ({ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 2, result }) }));
    return new McpSession("https://mcp.example.com/mcp", {}, endpoint.fetchFn).callToolOnce("ping", {});
  };
  const content = [{ type: "text", text: "pong" }];
  assert.deepEqual(await answerOf({ content }), { text: "pong", isError: false });
  assert.deepEqual(await answerOf({ content, isError: true }), { text: "pong", isError: true });
});

test("a JSON-RPC error keeps its code and the server's words apart from its message", async () => {
  const failureOf = async (error: object | string) => {
    const endpoint = sessionEndpoint(() => ({ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 2, error }) }));
    try {
      return await new McpSession("https://mcp.example.com/mcp", {}, endpoint.fetchFn).callTool("ping", {});
    } catch (failure) {
      assert.ok(failure instanceof McpRpcError);
      return [failure.message, failure.code, failure.remoteMessage];
    }
  };
  assert.deepEqual(await failureOf({ code: -32603, message: "it broke" }), ["mcp error -32603", -32603, "it broke"]);
  assert.deepEqual(await failureOf("it broke"), ["mcp error", null, '"it broke"']);
});

test("a call made once is refused before anything is sent when it cannot be made once", async () => {
  runConnectors(CONNECTORS.withAdapter("notion", { call: async () => "ran" }));
  const db = new MemoryMcpDatabase();
  db.servers = [serverRow("notion")];
  const pool = new McpPool(db);
  let requests = 0;
  pool.endpointFetch = async () => {
    requests += 1;
    return new Response("{}");
  };
  const refusalOn = async (connections: McpConnectionRow[]): Promise<Error> => {
    db.connections = connections;
    try {
      await pool.callOnce({ connectionId: "conn_1", tool: "ping", arguments: {}, caller: OPERATOR_CALLER });
    } catch (error) {
      assert.ok(error instanceof McpCallNotSentError);
      return error.cause;
    }
    throw new Error("the call was made");
  };
  const mcpServerId = serverRow("notion").id;
  const repeating = await refusalOn([connectionOf("mcp-test", { mcp_server_id: mcpServerId })]);
  assert.ok(repeating instanceof McpError);
  assert.equal(repeating.status, 422);
  assert.ok((await refusalOn([connectionOf("mcp-test", { mcp_server_id: mcpServerId, status: "disconnected" })])) instanceof McpDisconnectedError);
  assert.ok((await refusalOn([])) instanceof McpDisconnectedError);
  assert.equal(requests, 0);
});

/** A pool with a platform login of Notion, whose endpoint answers each call and records each request in `seen`. */
function platformLoginPool() {
  const db = new MemoryMcpDatabase();
  const server = serverRow("notion");
  db.servers = [server];
  db.connections = [connectionOf("mcp-test", { mcp_server_id: server.id, owner_scope: "platform", owner_id: null })];
  const pool = new McpPool(db);
  const { seen, fetchFn } = sessionEndpoint(() => OK_CALL);
  pool.endpointFetch = fetchFn;
  return { db, pool, seen };
}

const PLATFORM_CALL = { connectionId: "conn_1", tool: "ping", arguments: {} };
const METERED_CALLER = { orgId: "org_1", workspaceDir: null };

test("a call made once on a platform login counts against its caller's organisation, and none is sent past the cap", async () => {
  const { db, pool, seen } = platformLoginPool();
  pool.policy = limitedPolicy({ source: "plan", monthlyConnectorCalls: { notion: 1 } });
  await pool.callOnce({ ...PLATFORM_CALL, caller: METERED_CALLER });
  assert.deepEqual([...db.calls.values()], [1]);

  seen.length = 0;
  await assert.rejects(
    pool.callOnce({ ...PLATFORM_CALL, caller: METERED_CALLER }),
    (error: unknown) => error instanceof McpCallNotSentError && /plan limit reached: notion calls this month/.test(error.message),
  );
  assert.deepEqual(seen, []);
  assert.deepEqual([...db.calls.values()], [1]);
});

test("an operator's call made once on a platform login is neither counted nor capped", async () => {
  const { db, pool } = platformLoginPool();
  pool.policy = limitedPolicy({ source: "plan", monthlyConnectorCalls: { notion: 0 } });
  assert.deepEqual(await pool.callOnce({ ...PLATFORM_CALL, caller: OPERATOR_CALLER }), { text: "ok", isError: false });
  assert.equal(db.calls.size, 0);
});

test("a call made once keeps its answer when it cannot be counted", async () => {
  const { db, pool } = platformLoginPool();
  db.recordConnectorCall = () => Promise.reject(new Error("connection terminated"));
  assert.deepEqual(await pool.callOnce({ ...PLATFORM_CALL, caller: METERED_CALLER }), { text: "ok", isError: false });
});

test("a listed tool whose input schema is not a JSON Schema the box reads is offered taking any object, and its server checks the call", async () => {
  const listing = {
    jsonrpc: "2.0",
    id: 2,
    result: {
      tools: [
        { name: "lookup", inputSchema: { type: "object", properties: { id: { type: "string", required: true } } } },
        { name: "search", inputSchema: { type: "object", properties: { q: { type: "string" } } }, annotations: { readOnlyHint: true } },
        { name: "ping" },
      ],
    },
  };
  const endpoint = sessionEndpoint(() => ({ status: 200, body: JSON.stringify(listing) }));
  const tools = (await new McpSession("https://mcp.example.com/mcp", {}, endpoint.fetchFn).listTools()).map(remoteConnectorTool);
  assert.deepEqual(
    tools.map((tool) => [tool.name, tool.input_schema, tool.read_only_hint]),
    [
      ["lookup", { type: "object" }, null],
      ["search", { type: "object", properties: { q: { type: "string" } } }, true],
      ["ping", { type: "object" }, null],
    ],
  );
});

test("a listing with a tool that names none fails", async () => {
  const listing = { jsonrpc: "2.0", id: 2, result: { tools: [{ name: "ping" }, { name: "  ", description: "Blank" }] } };
  const endpoint = sessionEndpoint(() => ({ status: 200, body: JSON.stringify(listing) }));
  await assert.rejects(
    new McpSession("https://mcp.example.com/mcp", {}, endpoint.fetchFn).listTools(),
    (error: unknown) => error instanceof McpError && error.message === "mcp tool is missing a name",
  );
});

test("rpc payload that is not JSON is an McpError with its status and none of its body", () => {
  assert.throws(
    () => rpcPayload({ status: 502, headers: { "content-type": "text/plain" }, body: "upstream down\n" }),
    (error: unknown) => error instanceof McpError && error.status === 502 && error.message === "mcp 502: a body that is not JSON",
  );
  assert.throws(
    () => rpcPayload({ status: 200, headers: { "content-type": "application/json" }, body: "<html>" }),
    (error: unknown) => error instanceof McpError && error.status === 200,
  );
});

test("a long body that is not JSON is cut at a space, so no part of a token is kept", () => {
  const said = (body: string): string => {
    try {
      rpcPayload({ status: 502, body });
    } catch (error) {
      assert.ok(error instanceof McpReplyBodyError);
      return error.withRedactedBody({}).message;
    }
    throw new Error("the body was read as JSON");
  };
  const start = "down ".repeat(38).trim();
  assert.equal(said(`${start} synthetic-token-cut-here`), `mcp 502: ${start}`);
  assert.equal(said("x".repeat(201)), "mcp 502: a body that is not JSON");
  assert.equal(said("x".repeat(200)), `mcp 502: ${"x".repeat(200)}`);
});

test("rpc payload keeps jsonrpc result on 403", () => {
  const payload = rpcPayload({
    status: 403,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: { tools: [{ name: "create_draft" }] },
    }),
  }) as { result: { tools: Array<{ name: string }> } };
  assert.equal(payload.result.tools[0]?.name, "create_draft");
});

test("rpc payload 403 without result is an error", () => {
  assert.throws(
    () => rpcPayload({ status: 403, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: { message: "forbidden" } }) }),
    (error: unknown) => error instanceof McpError && error.status === 403 && /mcp 403/.test(error.message),
  );
});

test("rpc payload 401 stays 401", () => {
  assert.throws(
    () => rpcPayload({ status: 401, body: "" }),
    (error: unknown) => error instanceof McpError && error.status === 401 && /mcp 401/.test(error.message),
  );
});

test("syncTools uses stored catalog within TTL", async () => {
  const session = { listed: 0, async listTools() {
    this.listed += 1;
    return [{ name: "search", description: "Search", inputSchema: {} }];
  } };
  const pool = new McpPool(new MemoryMcpDatabase(), 10 * 60 * 1000);
  pool.session = async () => session as never;
  const connection = connectionRow({ id: "conn_1", status: "connected", ciphertext: Buffer.alloc(0), nonce: Buffer.alloc(0) });
  const server = serverRow("notion", { id: "mcp_notion", auth: "oauth" });
  const first = await pool.syncTools(connection, server);
  const second = await pool.syncTools(connection, server);
  assert.equal(session.listed, 1);
  assert.deepEqual(first, second);
  assert.deepEqual(first, [{ remote_name: "search", namespaced_name: "notion_search", description: "Search", input_schema: { type: "object" }, read_only_hint: null, destructive_hint: null }]);
  await pool.syncTools(connection, server, { force: true });
  assert.equal(session.listed, 2);
});

test("syncTools treats listed_at as fresh across a new pool", async () => {
  const session = { listed: 0, async listTools() {
    this.listed += 1;
    return [{ name: "search", description: "Search", inputSchema: {} }];
  } };
  const connection = connectionRow({ id: "conn_1", status: "connected", ciphertext: Buffer.alloc(0), nonce: Buffer.alloc(0) });
  const server = serverRow("notion", { id: "mcp_notion", auth: "oauth" });
  const db = new MemoryMcpDatabase();
  const firstPool = new McpPool(db, 10 * 60 * 1000);
  firstPool.session = async () => session as never;
  await firstPool.syncTools(connection, server);
  const secondPool = new McpPool(db, 10 * 60 * 1000);
  secondPool.session = async () => session as never;
  await secondPool.syncTools(connection, server);
  assert.equal(session.listed, 1);
});

test("syncTools re-lists when listed_at is older than the TTL", async () => {
  const session = { listed: 0, async listTools() {
    this.listed += 1;
    return [{ name: "search", description: "Search", inputSchema: {} }];
  } };
  const db = new MemoryMcpDatabase();
  db.tools = [
    storedTool(
      "conn_1",
      { remote_name: "search", namespaced_name: "notion_search", description: "Search", input_schema: { type: "object" } },
      new Date(Date.now() - 11 * 60 * 1000).toISOString(),
    ),
  ];
  const pool = new McpPool(db, 10 * 60 * 1000);
  pool.session = async () => session as never;
  await pool.syncTools(
    connectionRow({ id: "conn_1", status: "connected", ciphertext: Buffer.alloc(0), nonce: Buffer.alloc(0) }),
    serverRow("notion", { id: "mcp_notion", auth: "oauth" }),
  );
  assert.equal(session.listed, 1);
});

test("auth headers send OpenSea API key", () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const connection = connectionOf("os-test");
  assert.deepEqual(authHeaders(connection, serverRow("opensea")), { "X-API-KEY": "os-test" });
  assert.deepEqual(authHeaders(connection, serverRow("cigale")), { Authorization: "Bearer os-test" });
  assert.deepEqual(authHeaders(connection, serverRow("etherscan")), { Authorization: "Bearer os-test" });
});

test("a platform login sends the key its connector declares of its own; an organisation's login its own token", () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const manifest: Manifest = {
    slug: "acme",
    display_name: "Acme",
    endpoint: { url: "https://mcp.acme.example.com/mcp" },
    auth: { kind: "token", header: { name: "X-Acme-Key", prefix: "" }, instance: { own: true } },
    description: "",
  };
  const server = serverRow("acme", { id: "mcp_acme", auth: "token", manifest });
  const bearer = serverRow("custom", { ...server, manifest: { ...manifest, auth: { kind: "token", instance: { own: true } } } });
  const [ciphertext, nonce] = encryptPayload({}, KEY);
  const platform = connectionRow({ id: "conn_platform", status: "connected", owner_scope: "platform", owner_id: null, ciphertext, nonce });
  const org = connectionOf("org-token", { owner_scope: "org", owner_id: "org_1" });
  assert.deepEqual(authHeaders(platform, server), {}, "no key stored yet");
  assert.deepEqual(authHeaders(org, server), { "X-Acme-Key": "org-token" });
  setInstanceKeys(storeKeys({ "connector:acme": { token: "platform-key" } }));
  try {
    assert.deepEqual(authHeaders(platform, server), { "X-Acme-Key": "platform-key" });
    assert.deepEqual(authHeaders(platform, bearer), { Authorization: "Bearer platform-key" });
    assert.deepEqual(authHeaders(org, server), { "X-Acme-Key": "org-token" }, "an organisation's login keeps its own token");
    assert.deepEqual(authHeaders(platform, serverRow("custom", { ...server, manifest: { ...manifest, auth: { kind: "token" } } })), {}, "no platform key without auth.instance");
  } finally {
    setInstanceKeys({});
  }
  assert.deepEqual(authHeaders(platform, server), {});
});

test("an endpoint session sends a login's first credential field when it is not named token", () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const manifest: Manifest = {
    slug: "acme",
    display_name: "Acme",
    endpoint: { url: "https://mcp.acme.example.com/mcp" },
    auth: {
      kind: "token",
      fields: [{ name: "api_key", label: "Acme key" }],
      header: { name: "X-Acme-Key", prefix: "" },
      instance: { own: true },
    },
    description: "",
  };
  const server = serverRow("acme", { id: "mcp_acme", auth: "token", manifest });
  const [orgCiphertext, orgNonce] = encryptPayload({ api_key: "org-key" }, KEY);
  const org = connectionRow({ id: "conn_org", status: "connected", owner_scope: "org", owner_id: "org_1", ciphertext: orgCiphertext, nonce: orgNonce });
  const [ciphertext, nonce] = encryptPayload({}, KEY);
  const platform = connectionRow({ id: "conn_platform", status: "connected", owner_scope: "platform", owner_id: null, ciphertext, nonce });
  assert.deepEqual(authHeaders(org, server), { "X-Acme-Key": "org-key" });
  setInstanceKeys(storeKeys({ "connector:acme": { api_key: "platform-key" } }));
  try {
    assert.deepEqual(authHeaders(platform, server), { "X-Acme-Key": "platform-key" });
  } finally {
    setInstanceKeys({});
  }
});

test("sync OpenSea writes default-off and destructive tools Off, and reads On", async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const db = new MemoryMcpDatabase();
  const pool = new McpPool(db, 10 * 60 * 1000);
  pool.session = async () => ({
    async listTools() {
      return [
        { name: "search", description: "Search", inputSchema: {} },
        { name: "get_favorites", description: "Favorites", inputSchema: {} },
        { name: "get_instant_api_key", description: "Mint key", inputSchema: {} },
      ];
    },
  }) as never;
  const server = serverRow("opensea", { id: "mcp_opensea", auth: "token" });
  const first = await pool.syncTools(connectionOf("os-test", { owner_scope: "guild", owner_id: "guild_1" }), server, { force: true });
  const second = await pool.syncTools(connectionOf("os-test", { owner_scope: "guild", owner_id: "guild_1" }), server);
  assert.deepEqual(
    first.map((tool) => tool.namespaced_name),
    ["opensea_search", "opensea_get_favorites", "opensea_get_instant_api_key"],
  );
  assert.deepEqual(first, second);
  assert.deepEqual(first[0], { remote_name: "search", namespaced_name: "opensea_search", description: "Search", input_schema: { type: "object" }, read_only_hint: null, destructive_hint: null });
  assert.equal(db.bindings.get("mcp_tool:opensea_get_favorites:guild_1")?.enabled, false);
  assert.equal(db.bindings.get("mcp_tool:opensea_get_instant_api_key:guild_1")?.enabled, false);
  assert.equal(db.bindings.has("mcp_tool:opensea_search:guild_1"), false);
});

test("sync OpenSea rejects an unauthenticated catalog", async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const pool = new McpPool(new MemoryMcpDatabase());
  pool.session = async () => ({
    async listTools() {
      return [{ name: "get_instant_api_key", description: "Mint key", inputSchema: {} }];
    },
  }) as never;
  await assert.rejects(
    () => pool.syncTools(connectionOf("bad"), serverRow("opensea", { id: "mcp_opensea", auth: "token" }), { force: true }),
    (error: unknown) => error instanceof McpError && error.status === 401 && /api key was rejected/.test(error.message),
  );
});

const GITHUB_APP_KEYS = {
  app_id: "4242",
  slug: "guilds-test",
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_id: "Iv1.client",
  client_secret: "client-secret",
};
const GITHUB_SERVER = serverRow("github", { id: "mcp_github", auth: "oauth", config: { url: "https://api.githubcopilot.com/mcp/" } });

function githubLogin(repositories: RepositorySelection[]): McpConnectionRow {
  const [ciphertext, nonce] = encryptPayload({ installation_id: 77, account: "acme" }, KEY);
  return connectionRow({
    id: "conn_gh",
    status: "connected",
    owner_scope: "guild",
    owner_id: "guild_1",
    account_hint: "acme",
    ciphertext,
    nonce,
    settings: { repositories },
  });
}

const PICKED = [{ name: "shop", url: "https://github.com/acme/shop", default_branch: "main", remote_id: 101 }];

type GithubFakes = {
  /** The body of each token GitHub minted. */
  minted: Array<Record<string, unknown>>;
  /** The Authorization header of each tool call the endpoint received. */
  called: string[];
  /** The headers of every request the endpoint received. */
  sent: Array<Record<string, string>>;
};

/**
 * A pool whose GitHub API mints `ghs_<n>` tokens expiring at `expiry(n)`, and whose endpoint
 * lists `tools` and answers every tool call `answer`, "ok" by default, or 401 for a token `refuse` names.
 */
function githubPool(options: {
  expiry: (n: number) => number;
  refuse?: (token: string) => boolean;
  mint?: () => Response;
  tools?: Array<Record<string, unknown>>;
  answer?: string;
}): { pool: McpPool; fakes: GithubFakes; db: MemoryMcpDatabase } {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  setInstanceKeys(storeKeys({ "github-app": GITHUB_APP_KEYS }));
  const fakes: GithubFakes = { minted: [], called: [], sent: [] };
  const db = new MemoryMcpDatabase();
  const pool = new McpPool(db);
  runConnectors(CONNECTORS);
  pool.fetchFn = async (url, init = {}) => {
    assert.equal(url, "https://api.github.com/app/installations/77/access_tokens");
    if (options.mint) {
      return options.mint();
    }
    fakes.minted.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    const n = fakes.minted.length;
    return new Response(
      JSON.stringify({
        token: `ghs_${n}`,
        expires_at: new Date(options.expiry(n)).toISOString(),
        repositories: [{ id: 101, full_name: "acme/shop" }],
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    );
  };
  pool.endpointFetch = async (_url, init = {}) => {
    fakes.sent.push(init.headers as Record<string, string>);
    const authorization = String((init.headers as Record<string, string>).Authorization);
    const body = JSON.parse(String(init.body)) as { id?: number; method: string };
    if (options.refuse?.(authorization.replace("Bearer ", ""))) {
      return new Response("", { status: 401 });
    }
    if (body.method === "tools/call") {
      fakes.called.push(authorization);
    }
    const results: Record<string, unknown> = {
      "tools/call": { content: [{ type: "text", text: options.answer ?? "ok" }] },
      "tools/list": { tools: options.tools ?? [] },
    };
    const result = results[body.method] ?? {};
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { pool, fakes, db };
}

test("a GitHub App login's session sends a token for its picked repositories, minted again near expiry", async () => {
  const { pool, fakes } = githubPool({
    expiry: (n) => Date.now() + (n === 1 ? TOKEN_REFRESH_MS - 1000 : 3_600_000),
  });
  try {
      for (let index = 0; index < 3; index += 1) {
      assert.equal(await pool.call(githubLogin(PICKED), GITHUB_SERVER, { tool: "list_issues", arguments: {}, caller: OPERATOR_CALLER }), "ok");
    }
    assert.deepEqual(fakes.minted, [{ repository_ids: [101] }, { repository_ids: [101] }], "every permission the installation grants");
    assert.deepEqual(fakes.called, ["Bearer ghs_1", "Bearer ghs_2", "Bearer ghs_2"]);
  } finally {
    setInstanceKeys({});
  }
});

test("a GitHub App login whose token the endpoint refuses gets a new one and stays connected", async () => {
  const { pool, fakes, db } = githubPool({ expiry: () => Date.now() + 3_600_000, refuse: (token) => token === "ghs_1" });
  try {
    assert.equal(await pool.call(githubLogin(PICKED), GITHUB_SERVER, { tool: "list_issues", arguments: {}, caller: OPERATOR_CALLER }), "ok");
    assert.equal(fakes.minted.length, 2);
    assert.deepEqual(fakes.called, ["Bearer ghs_2"]);
    assert.deepEqual(db.saved, []);
  } finally {
    setInstanceKeys({});
  }
});

test("a call adds each installation token its sessions sent to the credentials it used", async () => {
  const { pool } = githubPool({ expiry: () => Date.now() + 3_600_000, refuse: (token) => token === "ghs_1" });
  const call = { tool: "list_issues", arguments: {}, caller: OPERATOR_CALLER };
  try {
    const renewed = new Set<string>();
    await pool.call(githubLogin(PICKED), GITHUB_SERVER, call, renewed);
    assert.deepEqual([...renewed], ["ghs_1", "ghs_2"]);
    const pooled = new Set<string>();
    await pool.call(githubLogin(PICKED), GITHUB_SERVER, call, pooled);
    assert.deepEqual([...pooled], ["ghs_2"]);
  } finally {
    setInstanceKeys({});
  }
});

test("a call's result is redacted of each installation token it sent, which no login stores", async () => {
  const { pool } = githubPool({
    expiry: () => Date.now() + 3_600_000,
    refuse: (token) => token === "ghs_1",
    answer: "issue 7 ghs_1 ghs_2",
  });
  try {
    const call = { tool: "list_issues", arguments: {}, caller: OPERATOR_CALLER };
    const renewed = "issue 7 [REDACTED:mcp_conn_gh_used_1] [REDACTED:mcp_conn_gh_used_2]";
    assert.equal(await pool.call(githubLogin(PICKED), GITHUB_SERVER, call), renewed);
    assert.equal(
      await pool.call(githubLogin(PICKED), GITHUB_SERVER, call),
      "issue 7 ghs_1 [REDACTED:mcp_conn_gh_used_1]",
      "a pooled session's token is recorded by each call that sends it",
    );
  } finally {
    setInstanceKeys({});
  }
});

test("a call on a pooled session adds the token that session sends, older than the one its login holds", async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const pool = new McpPool(new MemoryMcpDatabase());
  pool.endpointFetch = sessionEndpoint(() => OK_CALL).fetchFn;
  const server = serverRow("notion", { auth: "token" });
  const call = { tool: "ping", arguments: {}, caller: OPERATOR_CALLER };
  await pool.call(connectionOf("older-token"), server, call);
  const used = new Set<string>();
  await pool.call(connectionOf("stored-token"), server, call, used);
  assert.deepEqual(used, new Set(["stored-token", "older-token"]));
});

test("a call made once adds the token its session sends to the credentials it used", async () => {
  const { pool } = platformLoginPool();
  const used = new Set<string>();
  await pool.callOnce({ ...PLATFORM_CALL, caller: OPERATOR_CALLER }, used);
  assert.deepEqual([...used], ["mcp-test"]);
});

test("a call made once is redacted of the token its session sends, in its answer and in each kind of failure", async () => {
  const { pool } = platformLoginPool();
  const mark = "[REDACTED:mcp_conn_1_used_1]";
  const replies = (reply: { status: number; body: string }) => {
    pool.endpointFetch = sessionEndpoint(() => reply).fetchFn;
    return pool.callOnce({ ...PLATFORM_CALL, caller: OPERATOR_CALLER });
  };
  const rpc = (message: object) => ({ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 2, ...message }) });
  const answered = await replies(rpc({ result: { content: [{ type: "text", text: "saw mcp-test" }] } }));
  assert.deepEqual(answered, { text: `saw ${mark}`, isError: false });
  await assert.rejects(
    replies(rpc({ error: { code: -32602, message: "bad mcp-test" } })),
    (error: unknown) => error instanceof McpRpcError && error.code === -32602 && error.remoteMessage === `bad ${mark}`,
  );
  await assert.rejects(
    replies({ status: 502, body: "down for mcp-test" }),
    (error: unknown) => error instanceof McpError && error.status === 502 && error.message === `mcp 502: down for ${mark}`,
  );
});

test("a call made once on a login whose credentials cannot be read is not sent", async () => {
  const { db, pool, seen } = platformLoginPool();
  db.connections = db.connections.map((connection) => ({ ...connection, ciphertext: Buffer.from("unreadable") }));
  await assert.rejects(
    pool.callOnce({ ...PLATFORM_CALL, caller: OPERATOR_CALLER }),
    (error: unknown) => error instanceof McpCallNotSentError && error.status === 502 && /credentials could not be read/.test(error.message),
  );
  assert.deepEqual(seen, []);
});

test("GitHub refusing a GitHub App login's installation disconnects the login", async () => {
  const { pool, db } = githubPool({
    expiry: () => Date.now() + 3_600_000,
    mint: () => new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }),
  });
  const login = githubLogin(PICKED);
  db.connections = [login];
  try {
    await assert.rejects(
      pool.call(login, GITHUB_SERVER, { tool: "list_issues", arguments: {}, caller: OPERATOR_CALLER }),
      McpDisconnectedError,
    );
    assert.deepEqual(db.saved, ["conn_gh:disconnected"]);
  } finally {
    setInstanceKeys({});
  }
});

test("a GitHub App login lists the connector's toolsets, without the tools its manifest excludes, writes Off", async () => {
  const listed = (name: string, readOnly: boolean) => ({
    name,
    description: name,
    inputSchema: { type: "object" },
    annotations: readOnly ? { readOnlyHint: true } : {},
  });
  const { pool, fakes, db } = githubPool({
    expiry: () => Date.now() + 3_600_000,
    tools: [
      listed("list_issues", true),
      listed("issue_write", false),
      listed("merge_pull_request", false),
      listed("create_repository", false),
      listed("fork_repository", false),
    ],
  });
  try {
    const tools = await pool.syncTools(githubLogin(PICKED), GITHUB_SERVER, { force: true });
    assert.deepEqual(
      tools.map((tool) => tool.namespaced_name),
      ["github_list_issues", "github_issue_write", "github_merge_pull_request"],
    );
    assert.equal(db.bindings.has("mcp_tool:github_list_issues:guild_1"), false);
    assert.equal(db.bindings.get("mcp_tool:github_issue_write:guild_1")?.enabled, false);
    assert.equal(db.bindings.get("mcp_tool:github_merge_pull_request:guild_1")?.enabled, false);
    assert.ok(fakes.sent.length > 0);
    for (const headers of fakes.sent) {
      assert.equal(headers["X-MCP-Toolsets"], "repos,issues,pull_requests,actions");
      assert.equal(headers.Authorization, "Bearer ghs_1");
    }
  } finally {
    setInstanceKeys({});
  }
});

test("a GitHub App login with no repositories picked gets no token", async () => {
  const { pool, fakes } = githubPool({ expiry: () => Date.now() + 3_600_000 });
  try {
    await assert.rejects(
      pool.call(githubLogin([]), GITHUB_SERVER, { tool: "list_issues", arguments: {}, caller: OPERATOR_CALLER }),
      (error: unknown) => error instanceof McpError && /GitHub login for acme has no repositories picked/.test(error.message),
    );
    assert.deepEqual(fakes.minted, []);
  } finally {
    setInstanceKeys({});
  }
});
