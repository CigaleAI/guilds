import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { text } from "node:stream/consumers";

/** What the fixture does with a request: an HTTP reply, a closed connection, or no reply at all. */
export type CallReply = { status: number; body: object | string; location?: string } | "dropped" | "held";

export type RpcRequest = { id?: number; method: string; params?: { name?: string } };

/** A `tools/call` reply that carries `result`. */
export function resultReply(call: RpcRequest, result: object): CallReply {
  return { status: 200, body: { jsonrpc: "2.0", id: call.id, result } };
}

/** A `tools/call` reply that carries a JSON-RPC error. */
export function rpcErrorReply(call: RpcRequest, code: number, message: string): CallReply {
  return { status: 200, body: { jsonrpc: "2.0", id: call.id, error: { code, message } } };
}

/**
 * An MCP server over HTTP with OAuth and sessions, and its authorization server. It serves MCP at
 * `/mcp` and at `/moved`, where a redirect may send a request, and keeps the method of every MCP
 * request that arrives, before it decides anything about it. It accepts one access
 * token at a time; a refresh issues the next one, with a new refresh token.
 */
export async function startNotionMcp(accessToken: string, answer: (call: RpcRequest) => CallReply) {
  const sessions = new Set<string>();
  const state = {
    url: "",
    requests: [] as string[],
    /** The MCP requests that arrived at `/moved`. */
    moved: 0,
    refreshes: 0,
    /** The status a token refresh is answered with. */
    refreshStatus: 200,
    /** The OAuth error a token refresh is answered with when its status is not 200. */
    refreshError: "temporarily_unavailable",
    /** What happens between a token refresh's arrival and its answer. */
    duringRefresh: async (): Promise<void> => {},
    /** What `initialize` is answered with instead of a new session, when set. */
    initializeReply: null as CallReply | null,
    accessToken,
    /** The refresh token the last refresh issued. */
    refreshToken: "",
    answer,
    /** The `tools/call` requests that arrived. */
    calls: () => state.requests.filter((method) => method === "tools/call").length,
    /** Ends every session, as a server that restarts does. */
    forgetSessions: () => sessions.clear(),
    /** Stops accepting the access token the login holds. */
    revokeToken: () => {
      state.accessToken = randomUUID();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };

  const sendJson = (response: ServerResponse, status: number, body: object | string) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };

  const deliver = (request: IncomingMessage, response: ServerResponse, reply: CallReply) => {
    if (reply === "dropped") {
      request.socket.destroy();
    } else if (reply !== "held") {
      if (reply.location !== undefined) {
        response.setHeader("location", reply.location);
      }
      sendJson(response, reply.status, reply.body);
    }
  };

  const answerRpc = (request: IncomingMessage, response: ServerResponse, message: RpcRequest) => {
    state.requests.push(message.method);
    const reply = message.method === "tools/call" ? state.answer(message) : null;
    if (request.headers.authorization !== `Bearer ${state.accessToken}`) {
      sendJson(response, 401, { error: "invalid_token" });
    } else if (message.method === "initialize" && state.initializeReply !== null) {
      deliver(request, response, state.initializeReply);
    } else if (message.method === "initialize") {
      const id = randomUUID();
      sessions.add(id);
      response.setHeader("mcp-session-id", id);
      sendJson(response, 200, { jsonrpc: "2.0", id: message.id, result: {} });
    } else if (!sessions.has(String(request.headers["mcp-session-id"]))) {
      sendJson(response, 404, "");
    } else if (reply === null) {
      response.writeHead(202).end();
    } else {
      deliver(request, response, reply);
    }
  };

  const server = createServer(async (request, response) => {
    const body = await text(request);
    const { pathname, origin } = new URL(request.url ?? "/", state.url);
    if (pathname === "/mcp" || pathname === "/moved") {
      state.moved += pathname === "/moved" ? 1 : 0;
      answerRpc(request, response, JSON.parse(body) as RpcRequest);
    } else if (pathname === "/token") {
      state.refreshes += 1;
      await state.duringRefresh();
      if (state.refreshStatus !== 200) {
        sendJson(response, state.refreshStatus, { error: state.refreshError });
        return;
      }
      state.accessToken = randomUUID();
      state.refreshToken = randomUUID();
      sendJson(response, 200, { access_token: state.accessToken, refresh_token: state.refreshToken });
    } else {
      sendJson(response, 200, {
        authorization_servers: [origin],
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
      });
    }
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  state.url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/mcp`;
  return state;
}
