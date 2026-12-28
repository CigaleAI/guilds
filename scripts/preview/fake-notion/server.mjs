// The preview's fake Notion and scripted coach in one process
// (docs/contributing/preview-fake-notion.md): the forward proxy on 3128, which answers for the fake
// Notion MCP server; that server and its authorization server on 8084, for requests that use no proxy;
// and on 8082 the operator's pages (controls, call log, workspaces, sign-in) and the model endpoint.
//
//   FAKE_NOTION_TOKEN       required; the bearer token of the seeded logins
//   FAKE_NOTION_PUBLIC_URL  required; the URL a browser reaches port 8082 at
//   FAKE_NOTION_BIND        the address the ports listen on; every address by default

import http from "node:http";
import { text } from "node:stream/consumers";
import { answerCompletion } from "./coach.mjs";
import { COACH_MODEL, FAKE_NOTION_PORT, WORKSPACE_ID, WORKSPACES } from "./fixture.mjs";
import { fakeNotion } from "./notion.mjs";
import { fakeAuthorizationServer } from "./oauth.mjs";
import { createProxy } from "./proxy.mjs";

const PROXY_PORT = 3128;
const CONTROL_PORT = 8082;

const {
  FAKE_NOTION_TOKEN: token,
  FAKE_NOTION_PUBLIC_URL: publicUrl,
  FAKE_NOTION_BIND: bind,
} = process.env;
if (!token || !publicUrl) {
  console.error("fake-notion: FAKE_NOTION_TOKEN and FAKE_NOTION_PUBLIC_URL are required");
  process.exit(1);
}

/** A request listener that answers 400 when `handle` throws, as it does on a body that is not the JSON it reads. */
function answering(handle) {
  return (req, res) => {
    Promise.resolve(handle(req, res)).catch((error) => {
      console.error(`fake-notion: ${req.method} ${req.url}: ${error.message}`);
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(400).end();
      }
    });
  };
}

function sendJson(res, body) {
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body, null, 2));
}

const CONTROLS = `<!doctype html><title>Fake Notion</title>
<h1>Fake Notion</h1>
<p><a href="calls">Call log</a> · <a href="workspaces">Workspaces and their pages</a></p>
<form method="post" action="calls/reset"><button>Empty the call log</button></form>
${WORKSPACES.map(
  ({ id }) =>
    `<form method="post" action="sign-out"><button name="workspace" value="${id}">Sign out ${id}</button></form>`,
).join("\n")}`;

/** The access tokens the fake accepts, each with the id of its workspace. */
const tokens = new Map([[token, WORKSPACE_ID]]);
const notion = fakeNotion(tokens);
const authorizationServer = fakeAuthorizationServer(tokens, publicUrl);

/** Takes back every token of a workspace, as its owner revoking the app would. */
function signOut(workspace) {
  for (const [issued, id] of tokens) {
    if (id === workspace) {
      tokens.delete(issued);
    }
  }
}

const routes = {
  "GET /": (_req, res) => res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(CONTROLS),
  "GET /authorize": authorizationServer.authorize,
  "GET /workspaces": (_req, res) => sendJson(res, notion.readWorkspaces()),
  "POST /sign-out": async (req, res) => {
    signOut(new URLSearchParams(await text(req)).get("workspace"));
    res.writeHead(303, { location: "./" }).end();
  },
  "GET /calls": (_req, res) => sendJson(res, notion.readCalls()),
  "POST /calls/reset": (_req, res) => {
    notion.resetCalls();
    sendJson(res, notion.readCalls());
  },
  "GET /v1/models": (_req, res) =>
    sendJson(res, { object: "list", data: [{ id: COACH_MODEL, object: "model" }] }),
  "POST /v1/chat/completions": async (req, res) =>
    answerCompletion(JSON.parse(await text(req)), res),
};

const control = http.createServer(
  answering((req, res) => {
    const route = `${req.method} ${new URL(req.url, "http://localhost").pathname}`;
    return Object.hasOwn(routes, route) ? routes[route](req, res) : res.writeHead(404).end();
  }),
);

// The proxy hands this server its requests and tunnels for the fake's host, on any port.
const notionServer = http.createServer(
  answering((req, res) =>
    new URL(req.url, "http://localhost").pathname === "/mcp" ? notion.handle(req, res) : authorizationServer.handle(req, res),
  ),
);

createProxy(notionServer).listen(PROXY_PORT, bind);
notionServer.listen(FAKE_NOTION_PORT, bind);
control.listen(CONTROL_PORT, bind);
