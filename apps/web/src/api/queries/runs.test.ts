import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryClient } from "@tanstack/react-query";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";
import type { RunSummary } from "../types/runs";

const summary: RunSummary = {
  id: "r_1",
  agent_id: "a_1",
  status: "completed",
  kind: "direct",
  errors: [],
  generating: false,
  created_at: "2026-09-26T09:00:00.000Z",
  updated_at: "2026-09-26T09:05:00.000Z",
  group_chat_through_seq: null,
  instance_id: "a_1",
  instance_ordinal: 1,
};

test("an agent's runs are read as summaries", async () => {
  const requested: string[] = [];
  const window = new Window({ url: "http://localhost/" });
  const globals = {
    window,
    self: window,
    document: window.document,
    fetch: async (path: string) => {
      requested.push(path);
      return Response.json([summary]);
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const nodeGlobals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  const nodeEnv = process.env.NODE_ENV;
  let root: Root | null = null;
  let queries: QueryClient | null = null;
  try {
    for (const [name, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    process.env.NODE_ENV = "test";
    // React DOM and the query client tell browser from server when they load.
    const { act, createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { runKeys, useAgentRuns } = await import("./runs");

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queries = client;
    function AgentRuns() {
      useAgentRuns("a_1");
      return null;
    }
    const mounted = createRoot(document.createElement("div"));
    root = mounted;
    await act(async () => {
      mounted.render(createElement(QueryClientProvider, { client }, createElement(AgentRuns)));
    });
    // Joins the read the mounted hook started.
    await act(() =>
      client.refetchQueries({ queryKey: runKeys.agentRuns("a_1") }, { cancelRefetch: false }),
    );
    assert.ok(requested.length > 0);
    assert.deepEqual([...new Set(requested)], ["/api/agents/a_1/runs?view=summary"]);
    assert.deepEqual(client.getQueryData(runKeys.agentRuns("a_1")), [summary]);
    await act(async () => mounted.unmount());
    root = null;
  } finally {
    root?.unmount();
    queries?.clear();
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    for (const [name, descriptor] of nodeGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    await window.happyDOM.close();
  }
});
