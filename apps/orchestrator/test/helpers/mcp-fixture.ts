import { createServer, type IncomingMessage, type Server } from "node:http";
import { parseJsonObjectOrFail } from "./json.js";

export type McpPingFixture = {
  url: string;
  listed: number;
  called: number;
  close(): Promise<void>;
};

export async function startMcpPingFixture(): Promise<McpPingFixture> {
  const state: McpPingFixture = {
    url: "",
    listed: 0,
    called: 0,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
  let sessionId: string | null = null;
  const server: Server = createServer((request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk as Buffer));
    request.on("end", () => {
      let body: { id?: unknown; method?: string } = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as typeof body;
      } catch {
        response.statusCode = 400;
        response.end("not json");
        return;
      }
      const sid = String(request.headers["mcp-session-id"] ?? "");
      response.setHeader("content-type", "application/json");
      if (body.method === "initialize") {
        sessionId = "sess_fixture";
        response.setHeader("mcp-session-id", sessionId);
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              serverInfo: { name: "fixture", version: "1" },
            },
          }),
        );
        return;
      }
      if (body.method === "notifications/initialized") {
        response.end("{}");
        return;
      }
      if (!sessionId || sid !== sessionId) {
        response.statusCode = 400;
        response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { message: "missing session" } }));
        return;
      }
      if (body.method === "tools/list") {
        state.listed += 1;
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }] },
          }),
        );
        return;
      }
      if (body.method === "tools/call") {
        state.called += 1;
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "pong" }] },
          }),
        );
        return;
      }
      response.statusCode = 400;
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  state.url = `http://127.0.0.1:${port}/mcp`;
  return state;
}

/** What a `RenewingMcpFixture` answers a tool call: a result's text, or with a status of 400 or above a body that is not JSON. */
export type FixtureAnswer = { status: number; text: string };

/**
 * An OAuth MCP server on loopback with its own authorization server: `issues` holds the access tokens
 * a refresh gets, in order, each with `issuedRefresh` as its refresh token when that is set, `refused`
 * those a tool call gets a 401 for, and `called` the token each `tools/call` carried. `log` holds each
 * tool call and token exchange in the order they came, with the token it presented and its status.
 */
export type RenewingMcpFixture = {
  url: string;
  issues: string[];
  issuedRefresh: string | null;
  refused: Set<string>;
  called: string[];
  log: Array<{ request: "tools/call" | "token"; presented: string; status: number }>;
  answer: () => FixtureAnswer;
  close(): Promise<void>;
};

export async function startRenewingMcpFixture(): Promise<RenewingMcpFixture> {
  let origin = "";
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const reply = (status: number, body: object | string) => {
        response.statusCode = status;
        response.setHeader("content-type", "application/json");
        response.end(typeof body === "string" ? body : JSON.stringify(body));
      };
      const path = request.url ?? "";
      if (path.includes("oauth-protected-resource")) {
        reply(200, { resource: state.url, authorization_servers: [origin] });
        return;
      }
      if (path.includes("oauth-authorization-server")) {
        reply(200, { authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token` });
        return;
      }
      if (path === "/token") {
        const issued = state.issues.shift();
        const presented = new URLSearchParams(Buffer.concat(chunks).toString("utf8")).get("refresh_token") ?? "";
        const status = issued ? 200 : 400;
        state.log.push({ request: "token", presented, status });
        const renewed = state.issuedRefresh === null ? {} : { refresh_token: state.issuedRefresh };
        reply(status, issued ? { access_token: issued, expires_in: 3600, ...renewed } : { error: "invalid_grant" });
        return;
      }
      const message = parseJsonObjectOrFail(Buffer.concat(chunks).toString("utf8"));
      if (message.method !== "tools/call") {
        reply(200, { jsonrpc: "2.0", id: message.id, result: {} });
        return;
      }
      const token = String(request.headers.authorization).replace("Bearer ", "");
      state.called.push(token);
      if (state.refused.has(token)) {
        state.log.push({ request: "tools/call", presented: token, status: 401 });
        reply(401, "");
        return;
      }
      const { status, text } = state.answer();
      state.log.push({ request: "tools/call", presented: token, status });
      reply(status, status < 400 ? { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }] } } : text);
    });
  });
  const state: RenewingMcpFixture = {
    url: "",
    issues: [],
    issuedRefresh: null,
    refused: new Set(),
    called: [],
    log: [],
    answer: () => ({ status: 200, text: "pong" }),
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  state.url = `${origin}/mcp`;
  return state;
}
