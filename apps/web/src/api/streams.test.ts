import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryClient } from "@tanstack/react-query";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";
import type { RunStreamState } from "./streams";
import type { Run, RunMessage, RunSummary } from "./types/runs";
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
  instance_id: "a_1",
  instance_ordinal: 1,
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

/** A run's row at `seq`: the operator's message at 1, the agent's reply after it. */
function runRow(seq: number, content: string): RunMessage {
  return {
    id: seq,
    seq,
    payload: { role: seq === 1 ? "user" : "assistant", content },
    metadata: {},
    created_at: "2026-01-01T00:00:00.000Z",
    cost_usd: null,
  };
}

/** What the server holds of the runs a test follows, and the paths read from it. */
type RunServer = { runs: Map<string, Run>; messages: Map<string, RunMessage[]>; reads: string[] };

/** The server's run `id` commits `reply` as its last row and stops generating. */
function finishOnServer(server: RunServer, id: string, reply: string): void {
  server.runs.set(id, { ...run, id, generating: false });
  server.messages.set(id, [...(server.messages.get(id) ?? []), runRow(2, reply)]);
}

/** Re-reads the cached run alone, as the poll of a generating run does. */
function pollRun(client: QueryClient, id: string): Promise<void> {
  return client.refetchQueries({ queryKey: ["run", id], exact: true });
}

/**
 * Mounts `useRunStream` and the messages of run `r_1` of agent `a_1`, and of run `otherRunId` when
 * given, each with the operator's message both cached and on the server, generating on the server
 * and cached as `cachedGenerating`, runs `check`, and unmounts them.
 */
async function withRunStream(
  check: (mounted: MountedStream<RunStreamState>, server: RunServer) => Promise<void>,
  otherRunId?: string,
  cachedGenerating = true,
): Promise<void> {
  const ids = otherRunId ? [run.id, otherRunId] : [run.id];
  const server: RunServer = {
    runs: new Map(ids.map((id) => [id, { ...run, id }])),
    messages: new Map(ids.map((id) => [id, [runRow(1, `question of ${id}`)]])),
    reads: [],
  };
  const nodeFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const path = String(input);
    server.reads.push(path);
    const [, id = "", messages] = /^\/api\/runs\/([^/]+)(\/messages)?$/.exec(path) ?? [];
    return Response.json(messages ? server.messages.get(id) : server.runs.get(id));
  };
  try {
    await withStream(
      "/api/runs/r_1/stream",
      async (client) => {
        const { runKeys, useRun, useRunMessages } = await import("./queries/runs");
        const { useRunStream } = await import("./streams");
        client.setDefaultOptions({ queries: { staleTime: Infinity } });
        for (const id of ids) {
          client.setQueryData(runKeys.run(id), { ...run, id, generating: cachedGenerating });
          client.setQueryData(runKeys.runMessages(id), server.messages.get(id));
        }
        const { config_snapshot: _snapshot, ...summary } = run;
        client.setQueryData<RunSummary[]>(runKeys.agentRuns(run.agent_id), [summary]);
        const useFollowedRun = (id: string | undefined) => {
          useRun(id);
          useRunMessages(id);
          return useRunStream(run.agent_id, id);
        };
        return () => {
          useFollowedRun(otherRunId);
          return useFollowedRun(run.id);
        };
      },
      (mounted) => check(mounted, server),
    );
  } finally {
    globalThis.fetch = nodeFetch;
  }
}

test("finished_clears_generating_on_the_cached_run", async () => {
  await withRunStream(async ({ client, source, settle }, server) => {
    finishOnServer(server, "r_1", "the reply");
    await settle(() =>
      source.send("generation.finished", '{"generation": 1, "standing": "completed"}'),
    );
    assert.equal(client.getQueryData<Run>(["run", "r_1"])?.generating, false);
    assert.deepEqual(
      client.getQueryData<RunSummary[]>(["agent", "a_1", "runs"])?.map((item) => item.generating),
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
      client.getQueryData<RunSummary[]>(["agent", "a_1", "runs"])?.map((item) => item.generating),
      [true],
    );
  });
});

test("a_live_run_event_changes_only_its_own_run_among_the_instances_summaries", async () => {
  await withRunStream(async ({ client, source, settle }) => {
    const { config_snapshot: _snapshot, ...summary } = run;
    const first: RunSummary = { ...summary, generating: false };
    const second: RunSummary = {
      ...first,
      id: "r_2",
      instance_id: "inst_2",
      instance_ordinal: 2,
    };
    await settle(() => client.setQueryData(["agent", "a_1", "runs"], [first, second]));
    await settle(() => source.send("generation.started", '{"generation": 2}'));
    assert.deepEqual(client.getQueryData(["agent", "a_1", "runs"]), [
      { ...first, generating: true },
      second,
    ]);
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

test("a_run_that_reads_idle_rereads_its_messages_while_the_stream_is_silent", async () => {
  await withRunStream(async ({ client, source, settle }, server) => {
    await settle(() => source.onopen?.());
    server.reads.length = 0;
    await settle(() => pollRun(client, "r_1"));
    assert.deepEqual(server.reads, ["/api/runs/r_1"], "a generating run's messages are not polled");

    finishOnServer(server, "r_1", "the reply");
    await settle(() => pollRun(client, "r_1"));
    await settle(() => undefined);
    assert.deepEqual(client.getQueryData(["run", "r_1", "messages"]), [
      runRow(1, "question of r_1"),
      runRow(2, "the reply"),
    ]);
    const [poll, ...rereads] = server.reads.slice(1);
    assert.equal(poll, "/api/runs/r_1");
    assert.deepEqual(rereads, ["/api/runs/r_1", "/api/runs/r_1/messages"]);
  });
});

test("two_runs_of_an_agent_that_read_idle_each_show_their_own_reply", async () => {
  await withRunStream(async ({ client, settle }, server) => {
    for (const id of ["r_1", "r_2"]) {
      finishOnServer(server, id, `reply of ${id}`);
      await settle(() => pollRun(client, id));
      await settle(() => undefined);
    }
    for (const id of ["r_1", "r_2"]) {
      assert.deepEqual(client.getQueryData(["run", id, "messages"]), [
        runRow(1, `question of ${id}`),
        runRow(2, `reply of ${id}`),
      ]);
    }
  }, "r_2");
});

test("a_committed_message_replaces_the_cached_row_of_its_seq", async () => {
  await withRunStream(async ({ client, source, settle }) => {
    const messagesKey = ["run", "r_1", "messages"];
    const last = runRow(2, "the reply");
    await settle(() => client.setQueryData(messagesKey, [runRow(1, "before"), last]));
    const committed = runRow(1, "after");
    await settle(() => source.send("message.committed", JSON.stringify(committed)));
    assert.deepEqual(client.getQueryData(messagesKey), [committed, last]);
  });
});

test("events_delayed_past_the_idle_read_duplicate_no_row", async () => {
  await withRunStream(async ({ client, source, settle }, server) => {
    const rows = [runRow(1, "question of r_1"), runRow(2, "the reply")];
    const messagesKey = ["run", "r_1", "messages"];
    finishOnServer(server, "r_1", "the reply");
    await settle(() => pollRun(client, "r_1"));
    await settle(() => undefined);
    assert.deepEqual(client.getQueryData(messagesKey), rows);

    await settle(() => source.send("message.committed", JSON.stringify(rows[1])));
    assert.deepEqual(client.getQueryData(messagesKey), rows);
    await settle(() =>
      source.send("generation.finished", '{"generation": 1, "standing": "completed"}'),
    );
    await settle(() => undefined);
    assert.deepEqual(client.getQueryData(messagesKey), rows);
  });
});

/** Streams part of a reply, then has the poll alone read that the run finished with `the reply`. */
async function idleAfterPartialReply(
  { client, source, state, settle }: MountedStream<RunStreamState>,
  server: RunServer,
): Promise<void> {
  await settle(() => source.onopen?.());
  await settle(() => source.send("assistant.delta", '{"text": "half a sen"}'));
  await settle(() =>
    source.send(
      "tool.progress",
      '{"run_id": "r_1", "tool_call_id": "call_1", "lines": ["building"]}',
    ),
  );
  await settle(() => pollRun(client, "r_1"));
  assert.equal(state().live?.text, "half a sen");
  assert.equal(state().progress.size, 1);

  finishOnServer(server, "r_1", "the reply");
  await settle(() => pollRun(client, "r_1"));
  await settle(() => undefined);
}

test("a_partial_reply_left_by_a_silent_stream_clears_once_the_run_reads_idle", async () => {
  await withRunStream(async (mounted, server) => {
    await idleAfterPartialReply(mounted, server);
    assert.equal(mounted.state().live, null);
    assert.equal(mounted.state().progress.size, 0);
    assert.deepEqual(mounted.client.getQueryData(["run", "r_1", "messages"]), [
      runRow(1, "question of r_1"),
      runRow(2, "the reply"),
    ]);
  });
});

test("deltas_delayed_past_the_idle_read_leave_no_stale_fragment", async () => {
  await withRunStream(async (mounted, server) => {
    const { client, source, state, settle } = mounted;
    await idleAfterPartialReply(mounted, server);

    await settle(() => source.send("assistant.reasoning.delta", '{"text": "thinking"}'));
    assert.equal(state().live, null);
    await settle(() => source.send("assistant.delta", '{"text": "tence"}'));
    assert.equal(state().live, null);

    await settle(() => source.send("message.committed", JSON.stringify(runRow(2, "the reply"))));
    await settle(() =>
      source.send("generation.finished", '{"generation": 1, "standing": "completed"}'),
    );
    await settle(() => undefined);
    assert.deepEqual(client.getQueryData(["run", "r_1", "messages"]), [
      runRow(1, "question of r_1"),
      runRow(2, "the reply"),
    ]);
    assert.equal(state().live, null);
  });
});

test("the_next_turn_streams_after_an_idle_read", async () => {
  await withRunStream(async (mounted, server) => {
    const { client, source, state, settle } = mounted;
    await idleAfterPartialReply(mounted, server);

    await settle(() => source.send("generation.started", '{"generation": 2}'));
    await settle(() => source.send("assistant.delta", '{"text": "next"}'));
    assert.equal(state().live?.text, "next");
    assert.equal(client.getQueryData<Run>(["run", "r_1"])?.generating, true);

    const next = runRow(3, "next reply");
    server.messages.set("r_1", [...(server.messages.get("r_1") ?? []), next]);
    await settle(() => source.send("message.committed", JSON.stringify(next)));
    await settle(() =>
      source.send("generation.finished", '{"generation": 2, "standing": "completed"}'),
    );
    assert.equal(state().live, null);
  });
});

test("the_next_turn_streams_once_a_poll_reads_the_run_generating", async () => {
  await withRunStream(async (mounted, server) => {
    const { client, source, state, settle } = mounted;
    await idleAfterPartialReply(mounted, server);

    server.runs.set("r_1", run);
    await settle(() => pollRun(client, "r_1"));
    await settle(() => source.send("assistant.delta", '{"text": "next"}'));
    assert.equal(state().live?.text, "next");
  });
});

test("a_delta_streams_while_a_stale_cache_reads_idle_from_the_start", async () => {
  await withRunStream(
    async ({ source, state, settle }) => {
      await settle(() => source.send("assistant.delta", '{"text": "half a sen"}'));
      assert.equal(state().live?.text, "half a sen");
    },
    undefined,
    false,
  );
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
 * Mounts a coach session's queries and stream with two rows and a generating session, runs `check`
 * once the server holds four rows and an idle session, and unmounts it.
 */
async function withCoachStream(
  coach: Coach,
  check: (mounted: MountedStream<unknown>) => Promise<void>,
): Promise<void> {
  const session = { id: "s_1", generation_state: "generating", generation_number: 1 };
  const held = { rows: coachRows(2), session };
  const nodeFetch = globalThis.fetch;
  globalThis.fetch = async (input) =>
    Response.json(String(input).endsWith("/messages") ? held.rows : held.session);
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
      async (mounted) => {
        await mounted.settle(() => undefined);
        held.rows = coachRows(4);
        held.session = { ...session, generation_state: "idle" };
        await check(mounted);
      },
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
