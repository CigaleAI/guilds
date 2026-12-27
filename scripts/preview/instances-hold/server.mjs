// The preview's scripted model (docs/contributing/preview-instances-hold.md): an OpenAI-compatible
// Chat Completions API at /v1 whose replies model.mjs decides. It keeps the requests it holds, in
// memory, and calls nothing itself.

import { randomUUID } from "node:crypto";
import http from "node:http";
import { text } from "node:stream/consumers";
import { HOLD_BUNDLES, HOLD_LIMIT_MS, INSTANCES_HOLD_PORT, KEEP_ALIVE_MS } from "./fixture.mjs";
import { decideReply, expiredHoldReply, releasedHoldReply, releaseReply } from "./model.mjs";

const SERVED_MODELS = HOLD_BUNDLES.map((bundle) => bundle.servedModel);

/** The requests held now, each under the model it was sent to and the name it is held as. */
class HeldRequests {
  #held = new Set();
  #limitMs;

  constructor(limitMs) {
    this.#limitMs = limitMs;
  }

  /** Holds a request until its name is released, the limit passes, or its client goes; which of them ended it. */
  hold(model, name, res) {
    return new Promise((resolve) => {
      const end = (outcome) => {
        this.#held.delete(request);
        clearTimeout(limit);
        res.off("close", drop);
        resolve(outcome);
      };
      const drop = () => end("disconnected");
      const request = { model, name, end };
      const limit = setTimeout(end, this.#limitMs, "expired");
      res.on("close", drop);
      this.#held.add(request);
    });
  }

  /** Releases every request held as `name` on `model`; how many there were. */
  release(model, name) {
    const released = [...this.#held].filter((request) => request.model === model && request.name === name);
    for (const request of released) {
      request.end("released");
    }
    return released.length;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** A reply as the assistant message of a completion. */
function assistantMessage(reply) {
  if ("text" in reply) {
    return { role: "assistant", content: reply.text };
  }
  const call = { name: reply.tool, arguments: JSON.stringify(reply.arguments) };
  return {
    role: "assistant",
    content: null,
    tool_calls: [{ id: `call_${randomUUID()}`, type: "function", function: call }],
  };
}

/** Token counts at four characters a token: the model has no tokenizer. */
function estimateUsage(messages, message) {
  const [prompt, completion] = [messages, message].map((value) =>
    Math.ceil(JSON.stringify(value).length / 4),
  );
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
}

/** Sends a stream's headers, so the client's wait for a response is over before the reply is known. */
function openStream(res) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.flushHeaders();
}

/** Ends an open stream with a choice under the completion's `header`: its message in one chunk, then why it finished, then the usage when there is one. */
function writeCompletionChunks(res, header, { message, finish_reason }, usage) {
  const tool_calls = message.tool_calls?.map((call, index) => ({ index, ...call }));
  const delta = { ...message, ...(tool_calls ? { tool_calls } : {}) };
  const chunks = [
    { choices: [{ index: 0, delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason }] },
    ...(usage ? [{ choices: [], usage }] : []),
  ];
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify({ ...header, object: "chat.completion.chunk", ...chunk })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}

/** Answers a request with a reply; the stream of one that streams is already open. */
function sendCompletion(res, request, reply) {
  const message = assistantMessage(reply);
  const choice = { index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" };
  const usage = estimateUsage(request.messages, message);
  const header = {
    id: `chatcmpl-${randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    model: request.model,
  };
  if (request.stream) {
    writeCompletionChunks(res, header, choice, request.stream_options?.include_usage ? usage : null);
  } else {
    sendJson(res, 200, { ...header, object: "chat.completion", choices: [choice], usage });
  }
}

/** The request a body holds; null when it is not JSON with one of the models and a list of messages. */
function parseRequest(body) {
  try {
    const request = JSON.parse(body);
    return SERVED_MODELS.includes(request?.model) && Array.isArray(request.messages) ? request : null;
  } catch {
    return null;
  }
}

/** The model's HTTP server, not yet listening. A request is held for `limitMs` at most, its stream silent for `keepAliveMs`. */
export function createHoldingModelServer(limitMs = HOLD_LIMIT_MS, keepAliveMs = KEEP_ALIVE_MS) {
  const held = new HeldRequests(limitMs);

  /** Holds a request as `name`, its stream kept alive with comments, which no client reads as text; then answers it. */
  async function answerWhenReleased(res, request, name) {
    const keepAlive = request.stream ? setInterval(() => res.write(": held\n\n"), keepAliveMs) : undefined;
    const outcome = await held.hold(request.model, name, res);
    clearInterval(keepAlive);
    if (outcome !== "disconnected") {
      sendCompletion(res, request, outcome === "released" ? releasedHoldReply(name) : expiredHoldReply(name));
    }
  }

  async function answerCompletion(res, request) {
    if (request.stream) {
      openStream(res);
    }
    const decision = decideReply(request);
    if ("hold" in decision) {
      await answerWhenReleased(res, request, decision.hold);
    } else if ("release" in decision) {
      const count = held.release(request.model, decision.release);
      sendCompletion(res, request, releaseReply(decision.release, count));
    } else {
      sendCompletion(res, request, decision);
    }
  }

  return http.createServer(async (req, res) => {
    const route = `${req.method} ${req.url}`;
    if (route === "GET /health") {
      sendJson(res, 200, { ok: true });
    } else if (route === "GET /v1/models") {
      sendJson(res, 200, { object: "list", data: SERVED_MODELS.map((id) => ({ id, object: "model" })) });
    } else if (route === "POST /v1/chat/completions") {
      // A client that goes while it sends has no body, and must not end the server and its held requests.
      const request = parseRequest(await text(req).catch(() => ""));
      if (request === null) {
        sendJson(res, 400, { error: { message: "the body must be JSON with a listed model and a list of messages" } });
      } else {
        await answerCompletion(res, request);
      }
    } else {
      res.writeHead(404).end();
    }
  });
}

if (import.meta.main) {
  createHoldingModelServer().listen(INSTANCES_HOLD_PORT);
}
