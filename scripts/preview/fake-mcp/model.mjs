// The scripted model: an OpenAI-compatible model whose every answer follows from the request alone.
// It answers a user's message with one call of the rotating connector's tool, and that call's result
// with text that quotes its start. The call waits, so that a reader can open the run while it goes.

import { setTimeout as sleep } from "node:timers/promises";
import { FAKE_MODEL, TOOL_NAME } from "./fixture.mjs";

const QUOTE_MAX_CHARS = 300;

/** How long the model waits before it answers with a tool call, unless FAKE_MODEL_TOOL_DELAY_MS says. */
export const TOOL_DELAY_DEFAULT_MS = 8_000;
/** The longest such wait, well inside the 120 seconds the orchestrator gives a model's answer to start. */
export const TOOL_DELAY_MAX_MS = 30_000;

/** The wait FAKE_MODEL_TOOL_DELAY_MS holds as `value`, the default when it is unset. */
export function parseToolDelayMs(value) {
  if (value === undefined) {
    return TOOL_DELAY_DEFAULT_MS;
  }
  const delayMs = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!(delayMs <= TOOL_DELAY_MAX_MS)) {
    throw new Error(
      `FAKE_MODEL_TOOL_DELAY_MS must be a whole number of milliseconds from 0 to ${TOOL_DELAY_MAX_MS}, not "${value}"`,
    );
  }
  return delayMs;
}

/** Waits `delayMs`, or until the client of `res` disconnects; whether the client is still there. */
async function waitWhileConnected(res, delayMs) {
  const disconnected = new AbortController();
  const abort = () => disconnected.abort();
  res.once("close", abort);
  try {
    await sleep(delayMs, undefined, { signal: disconnected.signal });
  } catch {
    // The wait fails only when it is aborted.
  } finally {
    res.off("close", abort);
  }
  return !res.destroyed;
}

function textOf(content) {
  return Array.isArray(content) ? content.map((part) => part.text ?? "").join("\n") : (content ?? "");
}

/** The assistant message that answers `request`. */
function assistantMessage({ messages, tools = [] }) {
  const last = messages.at(-1);
  if (last?.role === "tool") {
    const quote = textOf(last.content).slice(0, QUOTE_MAX_CHARS);
    return { role: "assistant", content: `fake-model: the tool returned: ${quote}` };
  }
  const tool = tools.find(({ function: { name } }) => name.endsWith(`_${TOOL_NAME}`));
  if (last?.role !== "user" || !tool) {
    return { role: "assistant", content: `fake-model: this request offers no ${TOOL_NAME} tool.` };
  }
  const mode = /\bresult\b/i.test(textOf(last.content)) ? "result" : "failure";
  return {
    role: "assistant",
    content: "",
    tool_calls: [
      {
        id: `call_fake_${messages.length}`,
        type: "function",
        function: { name: tool.function.name, arguments: JSON.stringify({ mode }) },
      },
    ],
  };
}

/**
 * Answers a Chat Completions `request` on `res`, streamed when it asks for a stream. An answer that
 * is a tool call is sent after `toolDelayMs`, and not at all to a client that left meanwhile.
 */
export async function answerCompletion(request, res, toolDelayMs) {
  const message = assistantMessage(request);
  if (message.tool_calls && !(await waitWhileConnected(res, toolDelayMs))) {
    return;
  }
  const finish_reason = message.tool_calls ? "tool_calls" : "stop";
  const prompt_tokens = Math.ceil(JSON.stringify(request.messages).length / 4);
  const completion_tokens = Math.ceil(JSON.stringify(message).length / 4);
  const usage = { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
  const header = {
    id: `chatcmpl-fake-${request.messages.length}`,
    created: Math.floor(Date.now() / 1000),
    model: FAKE_MODEL,
  };
  if (!request.stream) {
    const choices = [{ index: 0, message, finish_reason }];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...header, object: "chat.completion", choices, usage }));
    return;
  }
  const delta = {
    ...message,
    ...(message.tool_calls && {
      tool_calls: message.tool_calls.map((call, index) => ({ index, ...call })),
    }),
  };
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const chunk of [
    { choices: [{ index: 0, delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason }] },
    { choices: [], usage },
  ]) {
    const event = { ...header, object: "chat.completion.chunk", ...chunk };
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  res.end("data: [DONE]\n\n");
}
