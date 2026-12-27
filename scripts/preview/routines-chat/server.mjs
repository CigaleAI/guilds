// The preview's scripted model (docs/contributing/preview-routines-chat.md): an OpenAI-compatible
// Chat Completions API at /v1 whose replies model.mjs decides. It calls nothing itself.

import { randomUUID } from "node:crypto";
import http from "node:http";
import { text } from "node:stream/consumers";
import { ROUTINES_CHAT_PORT, SCRIPTED_MODEL } from "./fixture.mjs";
import { decideReply } from "./model.mjs";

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

/** Streams a choice under the completion's `header`: its message in one chunk, then why it finished, then the usage when there is one. */
function writeCompletionStream(res, header, { message, finish_reason }, usage) {
  const tool_calls = message.tool_calls?.map((call, index) => ({ index, ...call }));
  const delta = { ...message, ...(tool_calls ? { tool_calls } : {}) };
  const chunks = [
    { choices: [{ index: 0, delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason }] },
    ...(usage ? [{ choices: [], usage }] : []),
  ];
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify({ ...header, object: "chat.completion.chunk", ...chunk })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}

function answerCompletion(res, request) {
  const message = assistantMessage(decideReply(request));
  const choice = { index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" };
  const usage = estimateUsage(request.messages, message);
  const header = {
    id: `chatcmpl-${randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    model: SCRIPTED_MODEL,
  };
  if (request.stream) {
    writeCompletionStream(res, header, choice, request.stream_options?.include_usage ? usage : null);
  } else {
    sendJson(res, 200, { ...header, object: "chat.completion", choices: [choice], usage });
  }
}

/** The request a body holds; null when it is not JSON with a list of messages. */
function parseRequest(body) {
  try {
    const request = JSON.parse(body);
    return Array.isArray(request?.messages) ? request : null;
  } catch {
    return null;
  }
}

/** The model's HTTP server, not yet listening. */
export function createScriptedModelServer() {
  return http.createServer(async (req, res) => {
    const route = `${req.method} ${req.url}`;
    if (route === "GET /health") {
      sendJson(res, 200, { ok: true });
    } else if (route === "GET /v1/models") {
      sendJson(res, 200, { object: "list", data: [{ id: SCRIPTED_MODEL, object: "model" }] });
    } else if (route === "POST /v1/chat/completions") {
      const request = parseRequest(await text(req));
      if (request === null) {
        sendJson(res, 400, { error: { message: "the body must be JSON with a list of messages" } });
      } else {
        answerCompletion(res, request);
      }
    } else {
      res.writeHead(404).end();
    }
  });
}

if (import.meta.main) {
  createScriptedModelServer().listen(ROUTINES_CHAT_PORT);
}
