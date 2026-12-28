// The fake Notion MCP server: in-memory workspaces, the four tools the coaches reach, and a log of
// every tools/call that arrives, with the workspace it reached. It gives out no MCP session, and an unauthorised call is logged like
// any other, so a call sent twice always shows as two entries.

import { randomUUID } from "node:crypto";
import { text } from "node:stream/consumers";
import { WORKSPACES } from "./fixture.mjs";

const PAGE_ID = { type: "string", description: "Notion page id." };

const TOOLS = [
  {
    name: "notion-search",
    description: "Search the workspace's pages by title and content.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "notion-fetch",
    description: "Read one page.",
    inputSchema: { type: "object", properties: { id: PAGE_ID }, required: ["id"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "notion-create-pages",
    description: "Create pages under a parent page.",
    inputSchema: {
      type: "object",
      properties: {
        parent: { type: "object", properties: { page_id: PAGE_ID }, required: ["page_id"] },
        pages: { type: "array", items: { type: "object" } },
      },
      required: ["parent", "pages"],
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: "notion-update-page",
    description: "Insert content into a page.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: PAGE_ID,
        command: { type: "string" },
        content: { type: "string" },
        position: { type: "object" },
      },
      required: ["page_id", "command"],
    },
    annotations: { readOnlyHint: false },
  },
];

/** A refusal Notion reports in a tool's result rather than as a protocol error, under its API's error `code`. */
class ToolError extends Error {
  constructor(message, code = "validation_error") {
    super(message);
    this.code = code;
  }
}

/** The write markers, and what becomes of the answer to a write whose title or content holds one. */
const LOST_ANSWERS = [
  ["test-timeout", "held"],
  ["test-drop", "dropped"],
];

function pageUrl(id) {
  return `https://www.notion.so/${id}`;
}

function pageKey(id) {
  return String(id).replaceAll("-", "").toLowerCase();
}

/** A workspace's tools by name, over its `pages`. */
function workspaceTools(pages) {
  function requirePage(id) {
    const page = pages.get(pageKey(id));
    if (!page) {
      throw new ToolError(`page ${id} was not found`, "object_not_found");
    }
    return page;
  }

  return {
    "notion-search": ({ query }) => {
      const wanted = String(query ?? "").toLowerCase();
      const found = [...pages.values()].filter((page) =>
        `${page.title}\n${page.content}`.toLowerCase().includes(wanted),
      );
      return { results: found.map(({ id, title }) => ({ id, title, url: pageUrl(id) })) };
    },
    "notion-fetch": ({ id }) => {
      const page = requirePage(id);
      const children = [...pages.values()].filter((child) => child.parent_id === page.id);
      return {
        title: page.title,
        content: page.content,
        children: children.map((child) => ({ id: child.id, title: child.title })),
        id: page.id,
        url: pageUrl(page.id),
      };
    },
    "notion-create-pages": ({ parent, pages: drafts }) => {
      const { id: parentId } = requirePage(parent?.page_id);
      const [draft] = Array.isArray(drafts) ? drafts : [];
      if (drafts?.length !== 1 || !draft?.properties?.title || typeof draft.content !== "string") {
        throw new ToolError("pages must hold one page with properties.title and content");
      }
      const id = randomUUID();
      pages.set(pageKey(id), {
        id,
        title: draft.properties.title,
        parent_id: parentId,
        content: draft.content,
      });
      return { pages: [{ id, url: pageUrl(id) }] };
    },
    "notion-update-page": ({ page_id: id, command, content, position }) => {
      const page = requirePage(id);
      if (command !== "insert_content" || position?.type !== "end" || typeof content !== "string") {
        throw new ToolError("only insert_content with content at position end is supported");
      }
      page.content = `${page.content}\n\n${content}`;
      return { page_id: page.id };
    },
  };
}

/** What becomes of the answer to a write that holds a marker in its title or content, or null when it is sent. */
function lostAnswer(tool, args) {
  if (tool !== "notion-create-pages" && tool !== "notion-update-page") {
    return null;
  }
  const payload = JSON.stringify([args.pages, args.content]);
  return LOST_ANSWERS.find(([marker]) => payload.includes(marker))?.[1] ?? null;
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** The fake server for logins that hold one of `tokens`, each with its workspace: its HTTP handler, its call log, and its pages. */
export function fakeNotion(tokens) {
  const workspaces = new Map(
    WORKSPACES.map(({ id, pages: seeded }) => {
      const pages = new Map(seeded.map((page) => [pageKey(page.id), { ...page }]));
      return [id, { pages, tools: workspaceTools(pages) }];
    }),
  );
  let calls = [];
  let listings = 0;

  function runTool(tools, tool, args) {
    try {
      if (!Object.hasOwn(tools, tool)) {
        throw new ToolError(`unknown tool ${tool}`);
      }
      return { content: [{ type: "text", text: JSON.stringify(tools[tool](args)) }] };
    } catch (error) {
      if (!(error instanceof ToolError)) {
        throw error;
      }
      const refusal = { object: "error", code: error.code, message: error.message };
      return { content: [{ type: "text", text: JSON.stringify(refusal) }], isError: true };
    }
  }

  /** Logs the call and runs it; a write whose answer is lost still changes the workspace. */
  function answerCall(message, workspace, res) {
    const { name: tool, arguments: args = {} } = message.params;
    const call = {
      seq: calls.length + 1,
      at: new Date().toISOString(),
      workspace,
      tool,
      arguments: args,
      outcome: "error",
    };
    calls.push(call);
    if (workspace === null) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const result = runTool(workspaces.get(workspace).tools, tool, args);
    call.outcome = lostAnswer(tool, args) ?? (result.isError ? "error" : "answered");
    if (call.outcome === "dropped") {
      res.destroy();
    } else if (call.outcome !== "held") {
      sendJson(res, 200, { jsonrpc: "2.0", id: message.id, result });
    }
  }

  const results = {
    initialize: ({ protocolVersion }) => ({
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "fake-notion", title: "Fake Notion" },
    }),
    "tools/list": () => {
      listings += 1;
      return { tools: TOOLS };
    },
  };

  return {
    async handle(req, res) {
      if (req.method !== "POST" || new URL(req.url, "http://localhost").pathname !== "/mcp") {
        sendJson(res, 405, { error: "POST /mcp only" });
        return;
      }
      const message = JSON.parse(await text(req));
      const workspace = tokens.get(req.headers.authorization?.replace(/^Bearer /, "")) ?? null;
      if (message.method === "tools/call") {
        answerCall(message, workspace, res);
      } else if (workspace === null) {
        sendJson(res, 401, { error: "unauthorized" });
      } else if (message.id === undefined) {
        res.writeHead(202).end();
      } else if (Object.hasOwn(results, message.method)) {
        const result = results[message.method](message.params);
        sendJson(res, 200, { jsonrpc: "2.0", id: message.id, result });
      } else {
        const error = { code: -32601, message: `unknown method ${message.method}` };
        sendJson(res, 200, { jsonrpc: "2.0", id: message.id, error });
      }
    },
    readCalls() {
      const byTool = {};
      for (const { tool } of calls) {
        byTool[tool] = (byTool[tool] ?? 0) + 1;
      }
      return { total: calls.length, by_tool: byTool, tools_list: listings, calls };
    },
    readWorkspaces() {
      return [...workspaces].map(([id, { pages }]) => ({ id, pages: [...pages.values()] }));
    },
    resetCalls() {
      calls = [];
      listings = 0;
    },
  };
}
