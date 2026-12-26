// The preview's scripted coach as a model endpoint (docs/contributing/preview-fake-coach.md): the
// model listing and Chat Completions, on one port. It makes no request of its own.

import http from "node:http";
import { text } from "node:stream/consumers";
import { answerCompletion } from "./coach.mjs";
import { COACH_MODEL, FAKE_COACH_PORT } from "./fixture.mjs";

const routes = {
  "GET /v1/models": (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: COACH_MODEL, object: "model" }] }));
  },
  "POST /v1/chat/completions": async (req, res) => answerCompletion(JSON.parse(await text(req)), res),
};

/** The sidecar's HTTP server, not yet listening. */
export function createFakeCoachServer() {
  return http.createServer(async (req, res) => {
    const route = `${req.method} ${new URL(req.url, "http://localhost").pathname}`;
    if (!Object.hasOwn(routes, route)) {
      res.writeHead(404).end();
      return;
    }
    try {
      await routes[route](req, res);
    } catch (error) {
      // A body that is not the JSON the route reads.
      console.error(`fake-coach: ${route}: ${error.message}`);
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(400).end();
      }
    }
  });
}

if (import.meta.main) {
  createFakeCoachServer().listen(FAKE_COACH_PORT);
}
