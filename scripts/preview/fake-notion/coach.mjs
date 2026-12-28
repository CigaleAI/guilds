// The scripted coach: an OpenAI-compatible model whose every answer follows from the request alone.
// The operator's message names tool calls in `fake:` directives, one per line. The coach makes them in
// order, over the turns that a card between them starts, and answers the last result with its text.

import {
  COACH_MODEL,
  NOTION_CONNECTION_ID,
  PARENT_PAGE_ID,
  WORKSPACES,
} from "./fixture.mjs";

const RESULT_MAX_CHARS = 600;
const REASON = "The operator asked for it with a fake: directive.";
const NEXT_DIRECTIVE = /\n(?=\s*fake(?:\[\w+\])?:)/i;
const DIRECTIVE = /^\s*fake(?:\[(\w+)\])?:\s*([\w-]+)\s*(.*)$/is;

const HELP = [
  "fake-coach: send one of these directives.",
  "",
  "- `fake: request`",
  "- `fake: search <query>`",
  "- `fake: fetch <page id>`",
  "- `fake: create <parent page id> <title> | <markdown content>`",
  "- `fake: append <page id> | <markdown content>`",
  "- `fake: write-tool`",
  "- `fake: connect`, in the Builder",
  "",
  "A message can hold several, one per line. After a card, the next runs once you decide it.",
  "",
  `\`fake[<connection id>]: ...\` names another login than \`${NOTION_CONNECTION_ID}\`.`,
  "",
  ...WORKSPACES.flatMap(({ id, pages }) => [
    `Pages of \`${id}\`:`,
    "",
    ...pages.map((page) => `- \`${page.id}\` ${page.title}`),
    "",
  ]),
].join("\n");

function readCall(tool, args) {
  return { tool: "call_connection_tool", arguments: { tool, arguments: args } };
}

function writeProposal(write) {
  return { tool: "propose_notion_write", arguments: { ...write, reason: REASON } };
}

/** The call each directive makes of the text after its name, the tool without its surface; null when the text does not fit. */
const DIRECTIVES = new Map([
  ["request", () => ({ tool: "request_connection_access", arguments: { reason: REASON } })],
  ["search", (query) => readCall("notion-search", { query })],
  ["fetch", (id) => (id ? readCall("notion-fetch", { id }) : null)],
  [
    "create",
    (text) => {
      const [, target_id, title, content] = /^(\S+)\s+([^|]+?)\s*\|\s*(.+)$/s.exec(text) ?? [];
      return target_id ? writeProposal({ operation: "create_page", target_id, title, content }) : null;
    },
  ],
  [
    "append",
    (text) => {
      const [, target_id, content] = /^([^\s|]+)\s*\|\s*(.+)$/s.exec(text) ?? [];
      return target_id ? writeProposal({ operation: "append", target_id, content }) : null;
    },
  ],
  [
    "write-tool",
    () =>
      readCall("notion-create-pages", {
        parent: { page_id: PARENT_PAGE_ID },
        pages: [{ properties: { title: "test-write-tool" }, content: "Never written." }],
      }),
  ],
  ["connect", () => ({ tool: "ask_org_connection", arguments: { server_ref: "notion", reason: REASON } })],
]);

function textOf(content) {
  return Array.isArray(content) ? content.map((part) => part.text ?? "").join("\n") : (content ?? "");
}

/** `studio` or `builder`, by the write tool the request offers; null for any other caller. */
function surfaceOf(tools = []) {
  const names = new Set(tools.map((tool) => tool.function.name));
  return ["studio", "builder"].find((surface) => names.has(`${surface}_propose_notion_write`)) ?? null;
}

/** The name of the tool a result answers, from the assistant message that called it. */
function calledTool(messages, callId) {
  const calls = messages.flatMap((message) => message.tool_calls ?? []);
  return calls.findLast((call) => call.id === callId)?.function.name ?? "tool";
}

/** The first directive with no call yet, of the operator's last message that has directives; undefined when each has one. */
function nextDirective(messages) {
  const asked = messages.findLastIndex(
    (message) => message.role === "user" && DIRECTIVE.test(textOf(message.content)),
  );
  const made = messages.slice(asked + 1).flatMap((message) => message.tool_calls ?? []).length;
  const directives = asked === -1 ? [] : textOf(messages[asked].content).split(NEXT_DIRECTIVE);
  return directives[made];
}

/** The assistant message that answers `request`. */
function assistantMessage({ messages, tools }) {
  const last = messages.at(-1);
  const directive = nextDirective(messages);
  if (last?.role === "tool" && directive === undefined) {
    const result = textOf(last.content).slice(0, RESULT_MAX_CHARS);
    const name = calledTool(messages, last.tool_call_id);
    return { role: "assistant", content: `fake-coach: ${name} returned: ${result}` };
  }
  const [, connectionId = NOTION_CONNECTION_ID, name = "", text = ""] = DIRECTIVE.exec(directive ?? "") ?? [];
  const surface = surfaceOf(tools);
  const call = surface && DIRECTIVES.get(name.toLowerCase())?.(text.trim());
  if (!call) {
    return { role: "assistant", content: HELP };
  }
  return {
    role: "assistant",
    content: "",
    tool_calls: [
      {
        id: `call_fake_${messages.length}`,
        type: "function",
        function: {
          name: `${surface}_${call.tool}`,
          arguments: JSON.stringify({ connection_id: connectionId, ...call.arguments }),
        },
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
