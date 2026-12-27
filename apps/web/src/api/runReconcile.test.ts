import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { QueryClient } from "@tanstack/react-query";
import { Window } from "happy-dom";
import type { RunStreamState } from "./streams";
import type { Run, RunMessage, RunMessageInput, RunSummary } from "./types/runs";
import type { JsonObject, JsonValue } from "./wire";

/** An EventSource the test drives: it opens, drops, and hands its listeners the events the test sends. */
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

  send(name: string, data: JsonValue): void {
    for (const listener of this.listeners.get(name) ?? [])
      listener(new MessageEvent(name, { data: JSON.stringify(data) }));
  }

  close(): void {}
}

/** A request the server holds until the test answers it. */
type HeldRequest = { line: string; answer: (response: Response) => void };

/** A run's reads as the server answers them at one moment. */
type ServerState = { run: JsonObject; rows: JsonObject[] };

const runLine = (id: string) => `GET /api/runs/${id}`;
const rowsLine = (id: string) => `GET /api/runs/${id}/messages`;
const postLine = "POST /api/runs/r_1/messages";
const startLine = "POST /api/agents/a_1/runs";
const listLine = "GET /api/agents/a_1/runs?view=summary";
const agentLine = "GET /api/agents/a_1";

const runView = (id: string, generating: boolean): JsonObject => ({
  id,
  agent_id: "a_1",
  status: "active",
  generating,
  pending_wake: null,
});

const row = (seq: number, payload: JsonObject): JsonObject => ({
  id: seq,
  seq,
  payload,
  metadata: {},
  created_at: "2026-01-01T00:00:00.000Z",
  cost_usd: null,
});

const system = row(0, { role: "system", content: "prompt" });
const question = row(1, { role: "user", content: "hello" });
const reply = row(2, { role: "assistant", content: "hi there" });
const toolCall = row(2, {
  role: "assistant",
  content: "",
  tool_calls: [{ id: "call_1", type: "function", function: { name: "script", arguments: "{}" } }],
});
const toolFailure = {
  ...row(3, { role: "tool", tool_call_id: "call_1", content: "exit 1" }),
  metadata: { tool_name: "script", tool_call_id: "call_1", error: "exit 1" },
};

const generatingState: ServerState = { run: runView("r_1", true), rows: [system, question] };
const finishedState: ServerState = { run: runView("r_1", false), rows: [system, question, reply] };
const finished = { generation: 1, standing: "completed" };

/** What the chat's hooks returned at their last render. */
type ChatView = {
  run: Run | undefined;
  rows: RunMessage[] | undefined;
  list: RunSummary[] | undefined;
  stream: RunStreamState;
  send: (input: RunMessageInput) => void;
  start: (message: string) => void;
};

/** The mounted hooks of an open chat, and the server and stream the test drives. */
type MountedChat = {
  client: QueryClient;
  view: () => ChatView;
  source: () => FakeEventSource;
  /** Every request sent since the log was last cleared. */
  log: string[];
  settle: (change: () => void | Promise<void>) => Promise<void>;
  /** Moves the fake clock. */
  advance: (ms: number) => Promise<void>;
  /** Answers the oldest held request of the line. */
  answer: (line: string, body: JsonValue, status?: number) => Promise<void>;
  /** Answers every held read, and those the answers cause, until none is left. */
  answerAll: (state: ServerState) => Promise<void>;
  /** Keeps the reads held now, to answer them, and no later one, when the returned function is called. */
  keepHeldReads: () => (state: ServerState) => Promise<void>;
  open: (runId: string) => Promise<void>;
};

/** Mounts the reads, stream and mutations of a chat open at `r_1`, with `cached` as its cached run. */
async function withChat(
  cached: JsonObject | null,
  check: (chat: MountedChat) => Promise<void>,
): Promise<void> {
  const window = new Window({ url: "http://localhost/" });
  const held: HeldRequest[] = [];
  const log: string[] = [];
  const globals = {
    window,
    self: window,
    document: window.document,
    EventSource: FakeEventSource,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const nodeEnv = process.env.NODE_ENV;
  const realFetch = globalThis.fetch;
  let unmount: (() => Promise<void>) | null = null;
  let queries: QueryClient | null = null;
  try {
    for (const [name, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    globalThis.fetch = (input, init) => {
      const line = `${init?.method ?? "GET"} ${String(input)}`;
      log.push(line);
      return new Promise((resolve) => held.push({ line, answer: resolve }));
    };
    process.env.NODE_ENV = "test";
    // React DOM and the query client tell browser from server when they load.
    const { act, createElement, useEffect } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { useAgent } = await import("./queries/agents");
    const runs = await import("./queries/runs");
    const { useRunStream } = await import("./streams");
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: Infinity, staleTime: 15_000 },
        mutations: { gcTime: Infinity },
      },
    });
    queries = client;
    if (cached) client.setQueryData(runs.runKeys.run("r_1"), cached);

    let latest: ChatView | null = null;
    function Chat({ runId }: { runId: string }) {
      const run = runs.useRun(runId);
      const rows = runs.useRunMessages(runId);
      const list = runs.useAgentRuns("a_1");
      useAgent("a_1");
      const stream = useRunStream("a_1", runId);
      const send = runs.useSendRunMessage("a_1");
      const start = runs.useStartRun("a_1");
      useEffect(() => {
        latest = {
          run: run.data,
          rows: rows.data,
          list: list.data,
          stream,
          send: (input) => send.mutate(input),
          start: (message) => start.mutate({ message }),
        };
      });
      return null;
    }

    FakeEventSource.opened = [];
    const mounted = createRoot(document.createElement("div"));
    // Replies and notifications take a few turns; the fake clock moves 1 ms in each.
    const settle = (change: () => void | Promise<void>) =>
      act(async () => {
        await change();
        for (let turn = 0; turn < 8; turn++) {
          await new Promise((resolve) => setImmediate(resolve));
          mock.timers.tick(1);
        }
      });
    // Unmounted inside act, React has no work left that would outlive the window.
    unmount = () => settle(() => mounted.unmount());
    const open = (runId: string) =>
      settle(() =>
        mounted.render(
          createElement(QueryClientProvider, { client }, createElement(Chat, { runId })),
        ),
      );
    const answer = async (line: string, body: JsonValue, status = 200) => {
      const index = held.findIndex((request) => request.line === line);
      const [request] = index < 0 ? [] : held.splice(index, 1);
      assert.ok(request, `${line} is held`);
      await settle(() => request.answer(Response.json(body, { status })));
    };
    const answerRead = (request: HeldRequest, { run, rows }: ServerState) => {
      const id = String(run.id);
      const body = new Map<string, JsonValue>([
        [runLine(id), run],
        [rowsLine(id), rows],
        [listLine, [run]],
        [agentLine, { id: "a_1" }],
      ]).get(request.line);
      assert.ok(body !== undefined, `${request.line} has an answer`);
      return settle(() => request.answer(Response.json(body)));
    };
    const answerAll = async (state: ServerState) => {
      let answered = 0;
      for (let request = held.shift(); request; request = held.shift()) {
        assert.ok(++answered < 40, "the reads end");
        await answerRead(request, state);
      }
    };
    const keepHeldReads = () => {
      const kept = held.splice(0);
      return async (state: ServerState) => {
        for (const request of kept) await answerRead(request, state);
      };
    };
    await open("r_1");
    await check({
      client,
      view: () => {
        assert.ok(latest, "the hooks have rendered");
        return latest;
      },
      source: () => {
        const source = FakeEventSource.opened.at(-1);
        assert.ok(source, "the stream is opened");
        return source;
      },
      log,
      settle,
      advance: (ms) => settle(() => mock.timers.tick(ms)),
      answer,
      answerAll,
      keepHeldReads,
      open,
    });
  } finally {
    await unmount?.();
    queries?.clear();
    mock.timers.reset();
    globalThis.fetch = realFetch;
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    for (const name of Object.keys(globals)) Reflect.deleteProperty(globalThis, name);
    await window.happyDOM.close();
  }
}

const seqs = (chat: MountedChat) => chat.view().rows?.map((item) => item.seq);

/** Checks the chat shows exactly these rows, idle in its run and its agent's list, and reads no more. */
async function assertIdleWithRows(chat: MountedChat, expected: number[]): Promise<void> {
  assert.deepEqual(seqs(chat), expected);
  assert.equal(chat.view().run?.generating, false);
  assert.deepEqual(chat.view().list?.map((run) => run.generating), [false]);
  chat.log.length = 0;
  await chat.advance(30_000);
  assert.deepEqual(chat.log, [], "an idle run is not read again");
}

/** Opens the stream and answers every read with `state`. */
async function connect(chat: MountedChat, state: ServerState): Promise<void> {
  await chat.settle(() => chat.source().onopen?.());
  await chat.answerAll(state);
  chat.log.length = 0;
}

test("a_reply_finished_before_the_stream_opens_is_shown_once", async () => {
  await withChat(runView("r_1", true), async (chat) => {
    await chat.answerAll(generatingState);
    await chat.settle(() => chat.source().onopen?.());
    await chat.answerAll(finishedState);
    await assertIdleWithRows(chat, [0, 1, 2]);
  });
});

test("a_reply_finished_while_the_first_reads_are_pending_is_shown_once", async () => {
  await withChat(null, async (chat) => {
    await chat.settle(() => {
      chat.source().onopen?.();
      chat.source().send("generation.started", { generation: 1 });
      chat.source().send("message.committed", reply);
      chat.source().send("generation.finished", finished);
    });
    await chat.answer(runLine("r_1"), generatingState.run);
    await chat.answer(rowsLine("r_1"), generatingState.rows);
    await chat.answer(listLine, [generatingState.run]);
    await chat.answerAll(finishedState);
    await assertIdleWithRows(chat, [0, 1, 2]);
  });
});

test("a_first_transcript_read_older_than_the_stream_is_replaced", async () => {
  await withChat(runView("r_1", true), async (chat) => {
    // The generation finishes here, before the stream is open to announce it.
    await chat.settle(() => chat.source().onopen?.());
    await chat.answer(rowsLine("r_1"), generatingState.rows);
    await chat.answerAll(finishedState);
    await assertIdleWithRows(chat, [0, 1, 2]);
  });
});

test("a_row_committed_while_the_first_transcript_read_is_pending_is_shown", async () => {
  await withChat(runView("r_1", true), async (chat) => {
    await chat.settle(() => chat.source().onopen?.());
    await chat.settle(() => chat.source().send("message.committed", reply));
    await chat.answer(rowsLine("r_1"), generatingState.rows);
    await chat.answerAll({ ...finishedState, run: generatingState.run });
    assert.deepEqual(seqs(chat), [0, 1, 2]);
  });
});

test("a_transcript_read_older_than_a_committed_row_does_not_erase_it", async () => {
  await withChat(runView("r_1", true), async (chat) => {
    await chat.answerAll(generatingState);
    await chat.settle(() => chat.source().onopen?.());
    const answerOlderReads = chat.keepHeldReads();
    await chat.settle(() => chat.source().send("message.committed", reply));
    await answerOlderReads(generatingState);
    assert.deepEqual(seqs(chat), [0, 1, 2]);
  });
});

test("a_poll_that_finds_the_generation_ended_reads_the_run_once", async () => {
  await withChat(runView("r_1", true), async (chat) => {
    await connect(chat, generatingState);
    await chat.settle(() => chat.source().send("assistant.delta", { text: "hi th" }));
    await chat.advance(2500);
    await chat.answer(listLine, [generatingState.run]);
    chat.log.length = 0;
    await chat.answer(runLine("r_1"), finishedState.run);
    await chat.answerAll(finishedState);
    assert.deepEqual(
      chat.log.toSorted(),
      [agentLine, listLine, rowsLine("r_1"), runLine("r_1")].toSorted(),
    );
    assert.equal(chat.view().stream.live, null);
    await assertIdleWithRows(chat, [0, 1, 2]);
  });
});

test("a_finished_event_reads_the_run_once", async () => {
  await withChat(runView("r_1", true), async (chat) => {
    await connect(chat, generatingState);
    await chat.settle(() => chat.source().send("generation.finished", finished));
    await chat.answerAll(finishedState);
    assert.deepEqual(
      chat.log.toSorted(),
      [agentLine, listLine, rowsLine("r_1"), runLine("r_1")].toSorted(),
    );
    await assertIdleWithRows(chat, [0, 1, 2]);
  });
});

test("a_tool_call_that_fails_at_once_is_shown_when_the_run_ends", async () => {
  await withChat(runView("r_1", true), async (chat) => {
    await connect(chat, generatingState);
    await chat.advance(2500);
    await chat.answerAll({
      run: runView("r_1", false),
      rows: [system, question, toolCall, toolFailure],
    });
    assert.equal(chat.view().rows?.at(-1)?.metadata.error, "exit 1");
    await assertIdleWithRows(chat, [0, 1, 2, 3]);
  });
});

test("a_send_reply_older_than_the_finished_generation_leaves_the_run_idle", async () => {
  await withChat(runView("r_1", false), async (chat) => {
    await connect(chat, { run: runView("r_1", false), rows: [system] });
    await chat.settle(() => chat.view().send({ runId: "r_1", content: "hello" }));
    assert.equal(chat.view().run?.generating, true, "a sent message shows the run generating");
    await chat.settle(() => {
      chat.source().send("generation.started", { generation: 1 });
      chat.source().send("message.committed", question);
      chat.source().send("message.committed", reply);
      chat.source().send("generation.finished", finished);
    });
    assert.equal(chat.view().run?.generating, false);
    await chat.answer(postLine, runView("r_1", true));
    assert.equal(chat.view().run?.generating, false, "the late reply does not show it generating");
    await chat.answerAll(finishedState);
    await assertIdleWithRows(chat, [0, 1, 2]);
  });
});

test("a_refused_send_does_not_hide_a_generation_that_started_meanwhile", async () => {
  await withChat(runView("r_1", false), async (chat) => {
    await connect(chat, { run: runView("r_1", false), rows: [system] });
    await chat.settle(() => chat.view().send({ runId: "r_1", content: "hello" }));
    await chat.settle(() => chat.source().send("generation.started", { generation: 1 }));
    await chat.answer(postLine, { detail: "The agent is generating" }, 409);
    await chat.answerAll(generatingState);
    assert.equal(chat.view().run?.generating, true);
  });
});

test("a_start_reply_older_than_the_cached_run_leaves_it_idle", async () => {
  await withChat(runView("r_1", false), async (chat) => {
    await connect(chat, finishedState);
    await chat.settle(() => chat.view().start("hello"));
    await chat.answer(startLine, runView("r_1", true));
    assert.equal(chat.view().run?.generating, false);
    await chat.answerAll(finishedState);
    await assertIdleWithRows(chat, [0, 1, 2]);
  });
});

test("reads_older_than_a_started_generation_do_not_show_the_run_idle", async () => {
  await withChat(runView("r_1", false), async (chat) => {
    const idle = { run: runView("r_1", false), rows: [system] };
    await chat.answerAll(idle);
    await chat.settle(() => chat.source().onopen?.());
    const answerOlderReads = chat.keepHeldReads();
    await chat.settle(() => chat.source().send("generation.started", { generation: 1 }));
    await answerOlderReads(idle);
    assert.equal(chat.view().run?.generating, true);
    assert.deepEqual(chat.view().list?.map((run) => run.generating), [true]);
  });
});

test("a_read_older_than_a_wake_change_does_not_undo_it", async () => {
  await withChat(runView("r_1", false), async (chat) => {
    const wake = { id: "w_1", due_at: "2026-01-02T00:00:00.000Z", reason: "check" };
    const waking = { ...runView("r_1", false), pending_wake: wake };
    await chat.answerAll({ run: waking, rows: [system] });
    await chat.settle(() => chat.source().onopen?.());
    const answerOlderReads = chat.keepHeldReads();
    await chat.settle(() => chat.source().send("run.wake.changed", { pending_wake: null }));
    await answerOlderReads({ run: waking, rows: [system] });
    assert.equal(chat.view().run?.pending_wake, null);
  });
});

test("a_reconnect_after_the_reply_finished_shows_it_once", async () => {
  await withChat(runView("r_1", true), async (chat) => {
    await connect(chat, generatingState);
    const dropped = chat.source();
    await chat.settle(() => dropped.onerror?.());
    await chat.advance(1000);
    assert.notEqual(chat.source(), dropped);
    await chat.settle(() => chat.source().onopen?.());
    await chat.answerAll(finishedState);
    await assertIdleWithRows(chat, [0, 1, 2]);
  });
});

test("a_late_read_of_one_conversation_leaves_the_next_one_as_it_is", async () => {
  await withChat(runView("r_1", true), async (chat) => {
    await chat.settle(() => chat.source().onopen?.());
    const answerReadsOfFirst = chat.keepHeldReads();
    await chat.open("r_2");
    await chat.settle(() => chat.source().onopen?.());
    const other = row(1, { role: "user", content: "another conversation" });
    await chat.answerAll({ run: runView("r_2", true), rows: [system, other] });
    await chat.settle(() => chat.source().send("assistant.delta", { text: "working" }));
    chat.log.length = 0;
    await answerReadsOfFirst(finishedState);
    assert.deepEqual(
      chat.view().rows?.map((item) => item.payload.content),
      ["prompt", "another conversation"],
    );
    assert.equal(chat.view().run?.id, "r_2");
    assert.equal(chat.view().run?.generating, true);
    assert.equal(chat.view().stream.live?.text, "working");
    assert.deepEqual(chat.log, [], "the other conversation's end reads nothing of this one");
  });
});

test("a_streamed_turn_is_shown_as_it_is_written_and_its_rows_once_in_order", async () => {
  await withChat(runView("r_1", true), async (chat) => {
    await connect(chat, { run: generatingState.run, rows: [system] });
    await chat.settle(() => {
      chat.source().send("generation.started", { generation: 1 });
      chat.source().send("assistant.delta", { text: "hi " });
      chat.source().send("assistant.delta", { text: "there" });
    });
    assert.equal(chat.view().stream.live?.text, "hi there");
    await chat.settle(() => {
      chat.source().send("message.committed", reply);
      chat.source().send("message.committed", question);
      chat.source().send("message.committed", reply);
    });
    assert.equal(chat.view().stream.live, null);
    assert.deepEqual(seqs(chat), [0, 1, 2]);
    assert.deepEqual(chat.log, [], "streamed rows are not read again");
  });
});
