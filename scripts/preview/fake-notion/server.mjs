// The preview's fake Notion and scripted coach in one process
// (docs/contributing/preview-fake-notion.md): the forward proxy on 3128, which answers for the fake
// Notion MCP server, and the call log and the model endpoint on 8082.
//
//   FAKE_NOTION_TOKEN  required; the bearer token the fake Notion accepts
//   FAKE_NOTION_BIND   the address both ports listen on; every address by default

import http from "node:http";
import { text } from "node:stream/consumers";
import { answerCompletion } from "./coach.mjs";
import { COACH_MODEL } from "./fixture.mjs";
import { fakeNotion } from "./notion.mjs";
import { createProxy } from "./proxy.mjs";

const PROXY_PORT = 3128;
const CONTROL_PORT = 8082;

const { FAKE_NOTION_TOKEN: token, FAKE_NOTION_BIND: bind } = process.env;
if (!token) {
  console.error("fake-notion: FAKE_NOTION_TOKEN is required");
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

const notion = fakeNotion(token);

const routes = {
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

// The MCP server listens on no port of its own: the proxy hands it requests and tunnels.
const notionServer = http.createServer(answering(notion.handle));

createProxy(notionServer).listen(PROXY_PORT, bind);
control.listen(CONTROL_PORT, bind);
