import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryClient } from "@tanstack/react-query";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

type Activity = { generating: boolean };
type Instances = { instances: Activity[] };

const idle: Instances = { instances: [{ generating: false }, { generating: false }] };

/** How many times each read ran. */
type Reads = { agent: number; instances: number; agents: number };

test(
  "reconciling_joins_the_pending_agent_read_and_leaves_instances_alone",
  { timeout: 10_000 },
  async () => {
    const window = new Window({ url: "http://localhost/" });
    const globals = {
      window,
      self: window,
      document: window.document,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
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
      const { QueryClient, QueryClientProvider, useQuery } = await import("@tanstack/react-query");
      const { agentKeys, useReconcileAgentActivity } = await import("../../../api/queries/agents");
      const { activityOutdated } = await import("./instances");

      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      queries = client;
      let releaseAgent = () => {};
      const reads: Reads = { agent: 0, instances: 0, agents: 0 };
      const readAgent = (): Promise<Activity> => {
        reads.agent += 1;
        if (reads.agent === 1) return Promise.resolve({ generating: true });
        return new Promise((resolve) => {
          releaseAgent = () => resolve({ generating: false });
        });
      };

      function Inspector() {
        const agent = useQuery({ queryKey: agentKeys.agent("a_1"), queryFn: readAgent });
        const instances = useQuery({
          queryKey: agentKeys.agentInstances("a_1"),
          queryFn: () => {
            reads.instances += 1;
            return Promise.resolve(idle);
          },
        });
        useQuery({
          queryKey: agentKeys.agents("g_1"),
          queryFn: () => {
            reads.agents += 1;
            return Promise.resolve([]);
          },
        });
        useReconcileAgentActivity(
          "g_1",
          "a_1",
          activityOutdated(Boolean(agent.data?.generating), instances.data?.instances ?? []),
          instances.dataUpdatedAt,
        );
        return null;
      }

      // React applies an update made inside `act` only once it ends, so each further round lets
      // the reads an update started land and render.
      const settle = async (change: () => unknown) => {
        await act(async () => {
          await change();
        });
        for (let round = 0; round < 4; round += 1) {
          await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
        }
      };
      const mounted = createRoot(document.createElement("div"));
      root = mounted;
      await settle(() =>
        mounted.render(createElement(QueryClientProvider, { client }, createElement(Inspector))),
      );
      assert.equal(reads.agent, 2, "the outdated activity started one agent read");

      // Instances polled while the agent read is held, each landing at a new time.
      for (let poll = 1; poll <= 5; poll += 1) {
        await settle(() =>
          client.setQueryData(agentKeys.agentInstances("a_1"), idle, { updatedAt: poll }),
        );
      }
      assert.equal(reads.instances, 1, "reconciling never reads the instances");
      assert.equal(reads.agent, 2, "every poll joins the pending agent read");
      assert.equal(client.getQueryState(agentKeys.agent("a_1"))?.fetchStatus, "fetching");

      await settle(() => releaseAgent());
      const agent = client.getQueryData<Activity>(agentKeys.agent("a_1"));
      const instances = client.getQueryData<Instances>(agentKeys.agentInstances("a_1"));
      assert.equal(
        activityOutdated(Boolean(agent?.generating), instances?.instances ?? []),
        false,
        "the agent reads idle",
      );
      const settled = { ...reads };
      await settle(() => {});
      assert.deepEqual(reads, settled, "nothing is read once the agent reads idle");

      await settle(() => mounted.unmount());
      root = null;
    } finally {
      root?.unmount();
      queries?.clear();
      if (nodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = nodeEnv;
      for (const name of Object.keys(globals)) Reflect.deleteProperty(globalThis, name);
      await window.happyDOM.close();
    }
  },
);
