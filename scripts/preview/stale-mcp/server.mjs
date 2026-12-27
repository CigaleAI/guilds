// The preview's stale connector (docs/contributing/preview-stale-mcp.md): a streamable HTTP MCP
// server at /mcp that lists, for each login's bearer token, that login's tools.
//
//   STALE_MCP_SECRET  required; what every login's token is made from

import http from "node:http";
import { text } from "node:stream/consumers";
import {
  bundleToken,
  CURRENT_TOOLS,
  privateToken,
  STALE_BUNDLES,
  STALE_MCP_PORT,
} from "./fixture.mjs";

/** What each method answers a login that lists `tools`. */
const RESULTS = {
  initialize: (_tools, params) => ({
    protocolVersion: params.protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: "test-stale", title: "test-stale" },
  }),
  "tools/list": (tools) => ({ tools }),
  "tools/call": () => ({
    content: [{ type: "text", text: "The test server answered this call." }],
  }),
};

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function answerMessage({ id, method, params }, tools, res) {
  if (id === undefined) {
    res.writeHead(202).end();
  } else if (Object.hasOwn(RESULTS, method)) {
    sendJson(res, 200, { jsonrpc: "2.0", id, result: RESULTS[method](tools, params) });
  } else {
    const error = { code: -32601, message: `unknown method ${method}` };
    sendJson(res, 200, { jsonrpc: "2.0", id, error });
  }
}

/** The connector's HTTP server, not yet listening, for logins whose tokens are made from `secret`. */
export function createStaleMcpServer(secret) {
  const toolsByAuthorization = new Map(
    STALE_BUNDLES.flatMap((bundle) => [
      [`Bearer ${bundleToken(secret, bundle)}`, CURRENT_TOOLS],
      [`Bearer ${privateToken(secret, bundle)}`, bundle.privateTools],
    ]),
  );
  return http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method !== "POST" || req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    const tools = toolsByAuthorization.get(req.headers.authorization);
    if (tools === undefined) {
      sendJson(res, 401, { error: "invalid_token" });
      return;
    }
    let message;
    try {
      message = JSON.parse(await text(req));
    } catch {
      res.writeHead(400).end();
      return;
    }
    answerMessage(message, tools, res);
  });
}

if (import.meta.main) {
  const secret = process.env.STALE_MCP_SECRET;
  if (!secret) {
    console.error("stale-mcp: STALE_MCP_SECRET is required");
    process.exit(1);
  }
  createStaleMcpServer(secret).listen(STALE_MCP_PORT);
}
