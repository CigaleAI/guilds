// The preview's scripted model (docs/contributing/preview-runs-history.md): an OpenAI-compatible
// Chat Completions API at /v1 whose replies model.mjs decides. It keeps nothing between requests
// and calls nothing itself.

import { randomUUID } from "node:crypto";
import http from "node:http";
import { text } from "node:stream/consumers";
import { HISTORY_BUNDLES, KEEP_ALIVE_MS, RUNS_HISTORY_PORT, SLOW_REPLY_MS } from "./fixture.mjs";
import { decideReply } from "./model.mjs";

const SERVED_MODELS = HISTORY_BUNDLES.map((bundle) => bundle.servedModel);

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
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

/** Sends a stream's headers, so the client's wait for a response is over before the reply comes. */
function openStream(res) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.flushHeaders();
}

/** A decided reply as the assistant's message: its text, or its one tool call under an id of its own. */
function assistantMessage({ text: content, call }) {
  if (call === undefined) {
    return { role: "assistant", content };
  }
  const toolCall = { id: `call_${randomUUID()}`, type: "function", function: call };
  return { role: "assistant", content: null, tool_calls: [toolCall] };
}

/** A message as a stream's delta, where each tool call carries its index. */
function messageDelta(message) {
  if (message.tool_calls === undefined) {
    return message;
  }
  return { ...message, tool_calls: message.tool_calls.map((call, index) => ({ index, ...call })) };
}

/** Why a completion with this message finished. */
function finishReason(message) {
  return message.tool_calls === undefined ? "stop" : "tool_calls";
}

/** Ends an open stream with a message under the completion's `header`: in one chunk, then why it finished, then the usage when there is one. */
function writeCompletionChunks(res, header, message, usage) {
  const chunks = [
    { choices: [{ index: 0, delta: messageDelta(message), finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: finishReason(message) }] },
    ...(usage ? [{ choices: [], usage }] : []),
  ];
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify({ ...header, object: "chat.completion.chunk", ...chunk })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}

/** Answers a request with a decided reply; the stream of one that streams is already open. */
function sendCompletion(res, request, reply) {
  const message = assistantMessage(reply);
  const usage = estimateUsage(request.messages, message);
  const header = {
    id: `chatcmpl-${randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    model: request.model,
  };
  if (request.stream) {
    writeCompletionChunks(res, header, message, request.stream_options?.include_usage ? usage : null);
  } else {
    const choices = [{ index: 0, message, finish_reason: finishReason(message) }];
    sendJson(res, 200, { ...header, object: "chat.completion", choices, usage });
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

/** Waits `ms`, or until the response's client goes; whether the client is still there. */
function waitWhileConnected(res, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms, true);
    res.once("close", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/** The model's HTTP server, not yet listening. A slow reply comes after `slowReplyMs`, its stream silent for `keepAliveMs` at most. */
export function createHistoryModelServer(slowReplyMs = SLOW_REPLY_MS, keepAliveMs = KEEP_ALIVE_MS) {
  /** Sends a reply after the slow wait, its stream kept alive with comments, which no client reads as text. */
  async function sendSlowCompletion(res, request, reply) {
    const keepAlive = request.stream ? setInterval(() => res.write(": working\n\n"), keepAliveMs) : undefined;
    const connected = await waitWhileConnected(res, slowReplyMs);
    clearInterval(keepAlive);
    if (connected) {
      sendCompletion(res, request, reply);
    }
  }

  async function answerCompletion(res, request) {
    const reply = decideReply(request);
    if (request.stream) {
      openStream(res);
    }
    if (reply.slow) {
      await sendSlowCompletion(res, request, reply);
    } else {
      sendCompletion(res, request, reply);
    }
  }

  return http.createServer(async (req, res) => {
    const route = `${req.method} ${req.url}`;
    if (route === "GET /health") {
      sendJson(res, 200, { ok: true });
    } else if (route === "GET /v1/models") {
      sendJson(res, 200, { object: "list", data: SERVED_MODELS.map((id) => ({ id, object: "model" })) });
    } else if (route === "POST /v1/chat/completions") {
      // A client that goes while it sends has no body, and must not end the server and its other requests.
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
  createHistoryModelServer().listen(RUNS_HISTORY_PORT);
}
