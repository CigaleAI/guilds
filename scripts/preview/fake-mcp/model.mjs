// The scripted model: an OpenAI-compatible model whose every answer follows from the request alone.
// It answers a user's message with one call of the rotating connector's tool, and that call's result
// with text that quotes its start.

import { FAKE_MODEL, TOOL_NAME } from "./fixture.mjs";

const QUOTE_MAX_CHARS = 300;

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

/** Answers a Chat Completions `request` on `res`, streamed when it asks for a stream. */
export function answerCompletion(request, res) {
  const message = assistantMessage(request);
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
