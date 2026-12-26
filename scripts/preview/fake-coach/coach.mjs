// The scripted coach: an OpenAI-compatible model whose every answer follows from the request alone.
// The operator's last message names one Studio tool and its arguments in a `fake:` directive, and a
// tool result is answered with its own text, so a turn never makes a second call.

import { COACH_MODEL } from "./fixture.mjs";

const RESULT_MAX_CHARS = 12_000;
const TOOL_PREFIX = "studio_";
const DIRECTIVE = /^\s*fake:\s*([a-z_]+)\s*(\{.*\})\s*$/s;

function textOf(content) {
  return Array.isArray(content) ? content.map((part) => part.text ?? "").join("\n") : (content ?? "");
}

/** The JSON value `text` holds; undefined when it is not JSON. */
function parsedJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The tool and arguments a `fake:` directive names; null for any other text. */
function parseDirective(text) {
  const [, name, json] = DIRECTIVE.exec(text) ?? [];
  const args = name && parsedJson(json);
  return args ? { tool: `${TOOL_PREFIX}${name}`, args } : null;
}

function helpText(offered) {
  return [
    "fake-coach: send `fake: <tool> <JSON arguments>`, the tool without `studio_`, for example `fake: list_guilds {}`.",
    "",
    "Tools offered:",
    "",
    ...offered.map((name) => `- \`${name}\``),
  ].join("\n");
}

/** The name of the tool a result answers, from the assistant message that called it. */
function calledTool(messages, callId) {
  const calls = messages.flatMap((message) => message.tool_calls ?? []);
  return calls.findLast((call) => call.id === callId)?.function.name ?? "tool";
}

/** A tool result quoted in a code block, indented when it is JSON and cut at RESULT_MAX_CHARS. */
function quotedResult(content) {
  const json = parsedJson(content);
  const text = json === undefined ? content : JSON.stringify(json, null, 2);
  const cut = text.length > RESULT_MAX_CHARS ? `${text.slice(0, RESULT_MAX_CHARS)}\n[cut]` : text;
  return `~~~~~~\n${cut}\n~~~~~~`;
}

/** The assistant message that answers `request`. */
function assistantMessage({ messages, tools = [] }) {
  const last = messages.at(-1);
  if (last?.role === "tool") {
    const name = calledTool(messages, last.tool_call_id);
    return { role: "assistant", content: `fake-coach: ${name} returned:\n\n${quotedResult(textOf(last.content))}` };
  }
  const offered = tools.map((tool) => tool.function.name);
  const directive = last?.role === "user" ? parseDirective(textOf(last.content)) : null;
  if (!directive || !offered.includes(directive.tool)) {
    return { role: "assistant", content: helpText(offered) };
  }
  return {
    role: "assistant",
    content: "",
    tool_calls: [
      {
        id: `call_fake_${messages.length}`,
        type: "function",
        function: { name: directive.tool, arguments: JSON.stringify(directive.args) },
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
    model: COACH_MODEL,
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
