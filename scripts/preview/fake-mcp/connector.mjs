// The fake OAuth MCP server and its authorization server. A credential generation is an access token
// and the refresh token issued with it, labelled A, B, C and so on. Each access token but the first
// answers one tools/call, the first answers none, and a call it no longer answers gets a 401: every
// call through the platform is refused once, refreshes, and is answered on the next generation. The
// answer holds the tokens of both generations. The log names generations and never holds a token.

import { randomBytes } from "node:crypto";
import { text } from "node:stream/consumers";
import { TOOL_MODES, TOOL_NAME } from "./fixture.mjs";

/** The bytes the orchestrator keeps of a tool result, its truncation marker aside. */
const RESULT_CUT_BYTES = 65_524;
const FILLER = "An ordinary sentence of the test result. ";
/** The start of a token that identifies it, so that one a cut left incomplete is found too. */
const TOKEN_PREFIX_CHARS = 16;

const TOOLS = [
  {
    name: TOOL_NAME,
    description: "Answers with test text that holds the login's own tokens.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: TOOL_MODES,
          description: "failure: the call fails. result: the call succeeds with a long result.",
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
];

function fakeToken() {
  return `fake_${randomBytes(16).toString("hex")}`;
}

/** The label of the generation at `index`: A to Z, then A1 to Z1, and on. */
function generationLabel(index) {
  const round = Math.floor(index / 26);
  return `${String.fromCharCode(65 + (index % 26))}${round || ""}`;
}

/** A refused call's body. Its last token lies across character 200, the length the orchestrator keeps of it once redacted. */
export function failureText(old, renewed) {
  return `The test server refused this call. Old ${old.access}, renewed ${renewed.access}, refresh ${old.refresh}. Next ${renewed.refresh}. Try again later.`;
}

/** A result longer than the orchestrator keeps, a token lying across the place it is cut. */
export function resultText(old, renewed) {
  const start = `The test server answered this call. Old ${old.access}, renewed ${renewed.access}, refresh ${old.refresh}, next ${renewed.refresh}.\n`;
  const beforeCut = RESULT_CUT_BYTES - TOKEN_PREFIX_CHARS - 4;
  return `${start.padEnd(beforeCut - 1, FILLER)} ${renewed.access} ${FILLER.repeat(100)}`;
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** The fake server whose login starts with `accessToken` and `refreshToken`: its HTTP handlers, its log, and its tokens. */
export function rotatingConnector({ accessToken, refreshToken }) {
  const generations = [{ label: "A", access: accessToken, refresh: refreshToken, spent: true }];
  let seq = 0;
  let calls = [];
  let exchanges = [];

  function entry(fields) {
    seq += 1;
    return { seq, at: new Date().toISOString(), ...fields };
  }

  function bearerOf(req) {
    return generations.find(({ access }) => req.headers.authorization === `Bearer ${access}`);
  }

  function answerCall({ id, params }, bearer, res) {
    const { name: tool, arguments: { mode = TOOL_MODES[0] } = {} } = params;
    const current = generations.at(-1);
    const call = entry({ tool, mode, authorised_by: bearer?.label ?? null, outcome: "401" });
    calls.push(call);
    if (bearer !== current || current.spent) {
      sendJson(res, 401, { error: "invalid_token" });
      return;
    }
    if (tool !== TOOL_NAME || !TOOL_MODES.includes(mode)) {
      call.outcome = "invalid";
      sendJson(res, 200, { jsonrpc: "2.0", id, error: "unknown tool or mode" });
      return;
    }
    current.spent = true;
    call.outcome = mode;
    const old = generations.at(-2);
    if (mode === "failure") {
      res.writeHead(500, { "content-type": "text/plain" }).end(failureText(old, current));
      return;
    }
    const content = [{ type: "text", text: resultText(old, current) }];
    sendJson(res, 200, { jsonrpc: "2.0", id, result: { content } });
  }

  const results = {
    initialize: ({ protocolVersion }) => ({
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "test-rotating", title: "test-rotating" },
    }),
    "tools/list": () => ({ tools: TOOLS }),
  };

  return {
    async handleMcp(req, res) {
      const message = JSON.parse(await text(req));
      const bearer = bearerOf(req);
      if (message.method === "tools/call") {
        answerCall(message, bearer, res);
      } else if (bearer !== generations.at(-1)) {
        sendJson(res, 401, { error: "invalid_token" });
      } else if (message.id === undefined) {
        res.writeHead(202).end();
      } else if (Object.hasOwn(results, message.method)) {
        const result = results[message.method](message.params);
        sendJson(res, 200, { jsonrpc: "2.0", id: message.id, result });
      } else {
        sendJson(res, 200, { jsonrpc: "2.0", id: message.id, error: "unknown method" });
      }
    },

    /** The token endpoint: the current generation's refresh token gets the next generation, and works once. */
    async handleToken(req, res) {
      const grant = new URLSearchParams(await text(req));
      const presented = generations.find(({ refresh }) => refresh === grant.get("refresh_token"));
      const exchange = entry({ refreshed: presented?.label ?? null, issued: null });
      exchanges.push(exchange);
      if (grant.get("grant_type") !== "refresh_token" || presented !== generations.at(-1)) {
        sendJson(res, 400, { error: "invalid_grant" });
        return;
      }
      const next = {
        label: generationLabel(generations.length),
        access: fakeToken(),
        refresh: fakeToken(),
        spent: false,
      };
      generations.push(next);
      exchange.issued = next.label;
      sendJson(res, 200, {
        access_token: next.access,
        refresh_token: next.refresh,
        token_type: "Bearer",
      });
    },

    readLog() {
      return { total: calls.length, calls, exchanges };
    },
    resetLog() {
      seq = 0;
      calls = [];
      exchanges = [];
    },
    readTokens() {
      return generations.map(({ label, access, refresh }) => ({ label, access, refresh }));
    },

    /** The names of the tokens `value` holds, whole or cut short: `access A`, `refresh A`. */
    tokensIn(value) {
      return generations.flatMap((generation) =>
        ["access", "refresh"]
          .filter((kind) => value.includes(generation[kind].slice(0, TOKEN_PREFIX_CHARS)))
          .map((kind) => `${kind} ${generation.label}`),
      );
    },
  };
}
