import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryClient } from "@tanstack/react-query";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";
import type { RunStreamState } from "./streams";
import type { Run } from "./types/runs";
import type { StudioMessage } from "./types/studio";

const run: Run = {
  id: "r_1",
  agent_id: "a_1",
  status: "active",
  kind: "schedule",
  config_snapshot: {
    model: "openrouter/openai/gpt-4o-mini",
    temperature: 1,
    max_tokens: 8192,
    max_steps: 30,
    max_tool_calls: 50,
    max_input_tokens: 100000,
    max_wake_ups: 10,
    max_turn_minutes: 30,
    keep_tool_result_generations: 1,
    max_scripts: 10,
    max_workspace_mib: 10240,
    browser: false,
    browser_language: "en-US",
    browser_optimized: false,
    browser_model: null,
    image_model: null,
    video_model: null,
    max_video_seconds: 8,
    harness: null,
    harness_model: null,
    harness_effort: null,
    secret_aliases: {},
    scripting: true,
    memory: true,
    thinking_level: "none",
    tools: [],
    mcp: [],
    secrets: [],
  },
  errors: [],
  generating: true,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  group_chat_through_seq: null,
};

/** An EventSource the test drives: it opens, and hands each listener the events the test sends. */
class FakeEventSource {
  static opened: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private readonly listeners = new Map<string, Array<(event: MessageEvent) => void>>();

  constructor(readonly url: string) {
    FakeEventSource.opened.push(this);
  }

  addEventListener(name: string, listener: (event: MessageEvent) => void): void {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }

  send(name: string, data: string): void {
    for (const listener of this.listeners.get(name) ?? [])
      listener(new MessageEvent(name, { data }));
  }

  close(): void {}
}

/** What a test of a stream holds: the query client, the stream, and what the hook returned last. */
type MountedStream<State> = {
  client: QueryClient;
  source: FakeEventSource;
  state: () => State;
  settle: (change: () => unknown) => Promise<void>;
};

/**
 * Mounts the hook `prepare` returns, once it has seeded the query client, checks that it opens
 * the stream at `url`, runs `check`, and unmounts it. `prepare` runs once the browser globals
 * are set, so it is where the hook's modules are imported.
 */
async function withStream<State>(
  url: string,
  prepare: (client: QueryClient) => Promise<() => State>,
  check: (mounted: MountedStream<State>) => Promise<void>,
): Promise<void> {
  const window = new Window({ url: "http://localhost/" });
  const globals = {
    window,
    self: window,
    document: window.document,
    EventSource: FakeEventSource,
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
    const { act, createElement, useEffect } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");

    const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
    queries = client;
    const useHook = await prepare(client);
    let latest: { state: State } | null = null;
    function Stream() {
      const state = useHook();
      useEffect(() => {
        latest = { state };
      });
      return null;
    }
    const mounted = createRoot(document.createElement("div"));
    root = mounted;
    const settle = (change: () => unknown) =>
      act(async () => {
        await change();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    FakeEventSource.opened = [];
    await settle(() =>
      mounted.render(createElement(QueryClientProvider, { client }, createElement(Stream))),
    );
    const source = FakeEventSource.opened.at(-1);
    assert.ok(source, "the stream is opened");
    assert.equal(source.url, url);
    const state = () => {
      assert.ok(latest, "the hook has rendered");
      return latest.state;
    };
    await check({ client, source, state, settle });
    // Unmounted inside act, React has no work left that would outlive the window.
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
}

/** Mounts `useRunStream` for run `r_1` of agent `a_1` with `run` cached, runs `check`, and unmounts it. */
function withRunStream(
  check: (mounted: MountedStream<RunStreamState>) => Promise<void>,
): Promise<void> {
  return withStream(
    "/api/runs/r_1/stream",
    async (client) => {
      const { runKeys } = await import("./queries/runs");
      const { useRunStream } = await import("./streams");
      client.setQueryData(runKeys.run(run.id), run);
      client.setQueryData(runKeys.agentRuns(run.agent_id), [run]);
      return () => useRunStream(run.agent_id, run.id);
    },
    check,
  );
}

test("finished_clears_generating_on_the_cached_run", async () => {
  await withRunStream(async ({ client, source, settle }) => {
    await settle(() =>
      source.send("generation.finished", '{"generation": 1, "standing": "completed"}'),
    );
    assert.equal(client.getQueryData<Run>(["run", "r_1"])?.generating, false);
    assert.deepEqual(
      client.getQueryData<Run[]>(["agent", "a_1", "runs"])?.map((item) => item.generating),
      [false],
    );
  });
});

test("started_marks_the_cached_run_generating", async () => {
  await withRunStream(async ({ client, source, settle }) => {
    const idle = { ...run, generating: false };
    await settle(() => {
      client.setQueryData(["run", "r_1"], idle);
      client.setQueryData(["agent", "a_1", "runs"], [idle]);
    });
    await settle(() => source.send("generation.started", '{"generation": 2}'));
    assert.equal(client.getQueryData<Run>(["run", "r_1"])?.generating, true);
    assert.deepEqual(
      client.getQueryData<Run[]>(["agent", "a_1", "runs"])?.map((item) => item.generating),
      [true],
    );
  });
});

test("a_reconnect_drops_the_streamed_turn_and_progress", async () => {
  await withRunStream(async ({ source, state, settle }) => {
    await settle(() => source.send("assistant.delta", '{"text": "half a sen"}'));
    await settle(() =>
      source.send(
        "tool.progress",
        '{"run_id": "r_1", "tool_call_id": "call_1", "lines": ["building"]}',
      ),
    );
    assert.equal(state().live?.text, "half a sen");
    assert.equal(state().progress.size, 1);
    await settle(() => source.onopen?.());
    assert.equal(state().live, null);
    assert.equal(state().progress.size, 0);
  });
});

test("a_studio_session_error_hands_its_detail_to_on_error", async () => {
  const details: string[] = [];
  await withStream(
    "/api/studio/sessions/s_1/stream",
    async () => {
      const { useStudioStream } = await import("./streams");
      return () => useStudioStream("s_1", (detail) => details.push(detail));
    },
    async ({ source, settle }) => {
      await settle(() => source.send("session.error", '{"detail": "input token limit reached"}'));
      assert.deepEqual(details, ["input token limit reached"]);
    },
  );
});

/** The first `count` rows of a coach's conversation. */
function coachRows(count: number): StudioMessage[] {
  return Array.from({ length: count }, (_, seq) => ({
    id: seq,
    session_id: "s_1",
    seq,
    generation: 1,
    payload: { role: "user", content: `row ${seq}` },
    metadata: null,
    cost_usd: null,
    created_at: "2026-01-01T00:00:00.000Z",
  }));
}

type Coach = "builder" | "studio";

/**
 * Mounts a coach session's queries and stream with two rows and a generating session cached,
 * while the server holds four rows and an idle session, runs `check`, and unmounts it.
 */
async function withCoachStream(
  coach: Coach,
  check: (mounted: MountedStream<unknown>) => Promise<void>,
): Promise<void> {
  const session = { id: "s_1", generation_state: "generating", generation_number: 1 };
  const nodeFetch = globalThis.fetch;
  globalThis.fetch = async (input) =>
    Response.json(
      String(input).endsWith("/messages") ? coachRows(4) : { ...session, generation_state: "idle" },
    );
  try {
    await withStream(
      `/api/${coach}/sessions/s_1/stream`,
      async (client) => {
        const { useBuilderMessages, useBuilderSession } = await import("./queries/builder");
        const { useStudioMessages, useStudioSession } = await import("./queries/studio");
        const { useBuilderStream, useStudioStream } = await import("./streams");
        client.setDefaultOptions({ queries: { staleTime: Infinity } });
        client.setQueryData([coach, "s_1"], session);
        client.setQueryData([coach, "s_1", "messages"], coachRows(2));
        const ignoreError = () => undefined;
        const useBuilder = () => {
          useBuilderSession("s_1");
          useBuilderMessages("s_1", false);
          return useBuilderStream("s_1", ignoreError);
        };
        const useStudio = () => {
          useStudioSession("s_1");
          useStudioMessages("s_1", false);
          return useStudioStream("s_1", ignoreError);
        };
        return coach === "builder" ? useBuilder : useStudio;
      },
      check,
    );
  } finally {
    globalThis.fetch = nodeFetch;
  }
}

for (const coach of ["builder", "studio"] as const) {
  const messagesKey = [coach, "s_1", "messages"];

  test(`finished_rereads_the_${coach}_conversation`, async () => {
    await withCoachStream(coach, async ({ client, source, settle }) => {
      assert.equal(client.getQueryData<StudioMessage[]>(messagesKey)?.length, 2);
      await settle(() => source.send("generation.finished", '{"generation": 1}'));
      await settle(() => undefined);
      assert.deepEqual(client.getQueryData(messagesKey), coachRows(4));
    });
  });

  test(`a_${coach}_session_that_reads_idle_rereads_its_conversation_without_the_stream`, async () => {
    await withCoachStream(coach, async ({ client, settle }) => {
      assert.equal(client.getQueryData<StudioMessage[]>(messagesKey)?.length, 2);
      await settle(() => client.refetchQueries({ queryKey: [coach, "s_1"], exact: true }));
      await settle(() => undefined);
      assert.deepEqual(client.getQueryData(messagesKey), coachRows(4));
    });
  });

  test(`a_${coach}_generation_that_ends_between_idle_reads_rereads_its_conversation`, async () => {
    await withCoachStream(coach, async ({ client, settle }) => {
      const idle = { id: "s_1", generation_state: "idle", generation_number: 1 };
      await settle(() => client.setQueryData([coach, "s_1"], idle));
      await settle(() => client.setQueryData(messagesKey, coachRows(2)));
      await settle(() =>
        client.setQueryData([coach, "s_1"], { ...idle, generation_number: 2 }),
      );
      await settle(() => undefined);
      assert.deepEqual(client.getQueryData(messagesKey), coachRows(4));
    });
  });

  test(`a_committed_${coach}_message_replaces_the_cached_row_of_its_seq`, async () => {
    await withCoachStream(coach, async ({ client, source, settle }) => {
      const [first, second] = coachRows(2);
      assert.ok(first);
      const changed = { ...first, payload: { role: "user", content: "changed" } };
      await settle(() => source.send("message.committed", JSON.stringify({ message: changed })));
      assert.deepEqual(client.getQueryData(messagesKey), [changed, second]);
    });
  });
}
