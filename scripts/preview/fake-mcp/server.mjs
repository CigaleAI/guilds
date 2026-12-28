// The preview's rotating connector and scripted model in one process
// (docs/contributing/preview-fake-mcp.md), on one port: the MCP server with its OAuth endpoints, the
// model endpoint, the call log, and the tokens.
//
//   FAKE_MCP_ACCESS_TOKEN     required; the access token the seeded login starts with
//   FAKE_MCP_REFRESH_TOKEN    required; its refresh token
//   FAKE_MODEL_TOOL_DELAY_MS  how long the model waits before its tool call: 0 to 30000, 8000 by default

import http from "node:http";
import { text } from "node:stream/consumers";
import { rotatingConnector } from "./connector.mjs";
import { FAKE_MCP_PORT, FAKE_MODEL } from "./fixture.mjs";
import { answerCompletion, parseToolDelayMs } from "./model.mjs";

function sendJson(res, body) {
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body, null, 2));
}

/**
 * The sidecar's HTTP server, not yet listening, for a login that starts with the given tokens. Its
 * model waits `toolDelayMs` before it answers with a tool call.
 */
export function createFakeMcpServer(tokens, toolDelayMs) {
  const connector = rotatingConnector(tokens);
  let model = { requests: 0, tokens_seen: [] };
  const readCalls = () => ({ ...connector.readLog(), model });

  const routes = {
    "POST /mcp": connector.handleMcp,
    "POST /token": connector.handleToken,
    "GET /.well-known/oauth-protected-resource/mcp": (req, res) => {
      const origin = `http://${req.headers.host}`;
      sendJson(res, { resource: `${origin}/mcp`, authorization_servers: [origin] });
    },
    "GET /.well-known/oauth-authorization-server": (req, res) => {
      const origin = `http://${req.headers.host}`;
      sendJson(res, {
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
      });
    },
    "GET /v1/models": (_req, res) =>
      sendJson(res, { object: "list", data: [{ id: FAKE_MODEL, object: "model" }] }),
    "POST /v1/chat/completions": async (req, res) => {
      const body = await text(req);
      model = {
        requests: model.requests + 1,
        tokens_seen: [...new Set([...model.tokens_seen, ...connector.tokensIn(body)])],
      };
      await answerCompletion(JSON.parse(body), res, toolDelayMs);
    },
    "GET /calls": (_req, res) => sendJson(res, readCalls()),
    "POST /calls/reset": (_req, res) => {
      connector.resetLog();
      model = { requests: 0, tokens_seen: [] };
      sendJson(res, readCalls());
    },
    "GET /tokens": (_req, res) => sendJson(res, connector.readTokens()),
  };

  return http.createServer(async (req, res) => {
    const route = `${req.method} ${new URL(req.url, "http://localhost").pathname}`;
    if (!Object.hasOwn(routes, route)) {
      res.writeHead(404).end();
      return;
    }
    try {
      await routes[route](req, res);
    } catch (error) {
      // A body that is not the JSON the route reads. Its text may hold a token, so only the class is logged.
      console.error(`fake-mcp: ${route}: ${error.name}`);
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(400).end();
      }
    }
  });
}

if (import.meta.main) {
  const { FAKE_MCP_ACCESS_TOKEN: accessToken, FAKE_MCP_REFRESH_TOKEN: refreshToken } = process.env;
  if (!accessToken || !refreshToken) {
    console.error("fake-mcp: FAKE_MCP_ACCESS_TOKEN and FAKE_MCP_REFRESH_TOKEN are required");
    process.exit(1);
  }
  let toolDelayMs;
  try {
    toolDelayMs = parseToolDelayMs(process.env.FAKE_MODEL_TOOL_DELAY_MS);
  } catch (error) {
    console.error(`fake-mcp: ${error.message}`);
    process.exit(1);
  }
  createFakeMcpServer({ accessToken, refreshToken }, toolDelayMs).listen(FAKE_MCP_PORT);
}
