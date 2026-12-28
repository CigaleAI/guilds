import type { QueryClient as QueryCacheClient } from "@tanstack/react-query";
import { Window } from "happy-dom";
import type { ComponentType } from "react";
import type { Root } from "react-dom/client";
import type { JsonObject } from "../../api/wire";
import type { ConversationMessageMetadata, StudioMessage } from "../../api/types/studio";

/** A tool message of a coach, whose result is `body`. */
export function toolMessage(
  seq: number,
  body: JsonObject,
  metadata: ConversationMessageMetadata | null = null,
): StudioMessage {
  return {
    id: seq,
    session_id: "s_1",
    seq,
    generation: 1,
    payload: { role: "tool", tool_call_id: "c1", content: JSON.stringify(body) },
    metadata,
    cost_usd: null,
    created_at: "2026-10-19T10:00:00Z",
  };
}

/** The API a coach page reads: what each path answers, a post's as `POST <path>`, and the paths held back. */
export type CoachServer = { replies: Record<string, () => Response>; held: Set<string> };

/** A mounted coach page, and what it posted. */
export type CoachPage = {
  posted: { path: string; body: string }[];
  client: QueryCacheClient;
  /** Runs `change`, then lets the page's requests and renders finish. */
  settle: (change?: () => unknown) => Promise<void>;
  /** Unmounts the view and mounts it again over the same query cache, while its data is still fresh. */
  reopen: (whileClosed: () => void) => Promise<void>;
};

/**
 * Mounts the view `loadView` returns over a fake API, runs `check`, and unmounts it. The view is
 * loaded once the DOM exists: React DOM and the query client tell browser from server as they load.
 */
export async function withCoachPage(
  server: CoachServer,
  loadView: () => Promise<ComponentType>,
  check: (page: CoachPage) => Promise<void>,
): Promise<void> {
  const window = new Window({ url: "http://localhost/" });
  const posted: CoachPage["posted"] = [];
  const reply = (request: string) => server.replies[request]?.() ?? Response.json({});
  const answer = async (path: string): Promise<Response> => {
    while (server.held.has(path)) await new Promise((resolve) => setTimeout(resolve, 0));
    return reply(path);
  };
  const fetchReply: typeof fetch = async (input, init) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (init?.method !== "POST") return answer(path);
    posted.push({ path, body: String(init.body) });
    return reply(`POST ${path}`);
  };
  const globals = {
    window,
    self: window,
    document: window.document,
    fetch: fetchReply,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const nodeGlobals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  const nodeEnv = process.env.NODE_ENV;
  let root: Root | null = null;
  try {
    for (const [name, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    process.env.NODE_ENV = "test";
    const { act, createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const View = await loadView();
    // A finite gcTime leaves a timer after the view unmounts that keeps the test running.
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: Infinity, staleTime: 15_000 },
        mutations: { gcTime: Infinity },
      },
    });
    const settle: CoachPage["settle"] = async (change) => {
      await act(async () => {
        await change?.();
      });
      for (let tick = 0; tick < 20; tick++) {
        await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      }
    };
    const open = () => {
      const mounted = createRoot(document.body.appendChild(document.createElement("div")));
      root = mounted;
      return settle(() =>
        mounted.render(createElement(QueryClientProvider, { client }, createElement(View))),
      );
    };
    const close = () => settle(() => root?.unmount());
    try {
      await open();
      await check({
        posted,
        client,
        settle,
        reopen: async (whileClosed) => {
          await close();
          whileClosed();
          await open();
        },
      });
    } finally {
      server.held.clear();
      await close();
      client.clear();
    }
  } finally {
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    for (const [name, descriptor] of nodeGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    await window.happyDOM.close();
  }
}
