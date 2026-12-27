import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { generationLive } from "../../src/generation/completion.js";
import { PolicyError } from "../../src/policy/index.js";
import { RunRequestError } from "../../src/generation/errors.js";
import { pendingToolCalls } from "../../src/generation/tool-calls.js";
import { LLMError, type ModelEndpoint, type ModelRequest } from "../../src/llm/completion.js";
import { TokenCountError } from "../../src/llm/token-counter.js";
import { sleep } from "../../src/lib/event.js";
import { withRemainingToolCalls } from "../../src/toolbox/index.js";
import { tempDir } from "../helpers/env.js";
import {
  abortableHang,
  completionReply,
  deferred,
  FakeDB,
  FakeSandboxes,
  fakeStream,
  hangForever,
  makeLoop,
  seededLoop,
} from "../helpers/generation.js";
import { limitedPolicy } from "../helpers/policy.js";
import { restoreBindings, scriptOperator, waitTask } from "../helpers/generation-suite.js";

const live = generationLive;

after(restoreBindings);

describe("generation cancel", { concurrency: 1 }, () => {
  test("a cancel while the run's input is counted records the cancel alone", async () => {
    restoreBindings();
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      max_input_tokens: 100000,
      tools: [],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    const counting = deferred();
    live.countInputTokens = (_model, _messages, _tools, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new TokenCountError("token count cancelled")), { once: true });
        counting.resolve();
      });
    live.streamCompletion = async function* shouldNotRun() {
      yield await Promise.reject(new Error("model should not be called"));
    };
    await loop.beginGeneration("r_1", "a_1");
    loop.generateInBackground("r_1", 1);
    await counting.promise;
    assert.ok(await loop.cancel("r_1"));
    assert.deepEqual(
      (db.run.errors as Array<Record<string, unknown>>).map((entry) => entry.operation),
      ["generation.cancelled"],
    );
    restoreBindings();
  });

  test("a run's input count that resolves after a cancel records the cancel alone", async () => {
    restoreBindings();
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      max_input_tokens: 100000,
      tools: [],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    const counting = deferred();
    live.countInputTokens = (_model, _messages, _tools, signal) =>
      new Promise((resolve) => {
        if (signal?.aborted) {
          resolve(snapshot.max_input_tokens + 1);
        }
        signal?.addEventListener("abort", () => resolve(snapshot.max_input_tokens + 1), { once: true });
        counting.resolve();
      });
    live.streamCompletion = async function* shouldNotRun() {
      yield await Promise.reject(new Error("model should not be called"));
    };
    await loop.beginGeneration("r_1", "a_1");
    loop.generateInBackground("r_1", 1);
    await counting.promise;
    assert.ok(await loop.cancel("r_1"));
    assert.deepEqual(
      (db.run.errors as Array<Record<string, unknown>>).map((entry) => entry.operation),
      ["generation.cancelled"],
    );
    restoreBindings();
  });

  test("pending_tool_calls_skips_resolved_ids", () => {
    const rows = [
      {
        payload: {
          role: "assistant" as const,
          content: "",
          tool_calls: [
            { id: "call_1", type: "function" as const, function: { name: "bash", arguments: "{}" } },
            { id: "call_2", type: "function" as const, function: { name: "note_list", arguments: "{}" } },
          ],
        },
        metadata: { generation: 3 },
      },
      {
        payload: { role: "tool" as const, tool_call_id: "call_1", content: "ok" },
        metadata: { generation: 3 },
      },
    ];
    const pending = pendingToolCalls(rows);
    assert.equal(pending.length, 1);
    const [call, generation] = pending[0]!;
    assert.equal(call.id, "call_2");
    assert.equal(generation, 3);
  });

  test("cancel_idle_run_is_noop", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const created = await loop.runs.createRun("a_1", null);
    assert.equal(await loop.cancel(String(created.id)), null);
    assert.ok(db.run);
    assert.deepEqual(db.run.errors, []);
    assert.deepEqual(
      db.messages.map((row) => (row.payload as Record<string, unknown>).role),
      ["system"],
    );
  });

  test("add_message_conflicts_while_same_run_generating", async () => {
    const { loop } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const created = await loop.runs.createRun("a_1", null);
    await loop.beginGeneration(String(created.id), "a_1");
    await assert.rejects(() => loop.addMessage(String(created.id), "hello"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.equal(error.detail, "generation already in progress");
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("cancel_during_llm_records_error_without_assistant", async () => {
    restoreBindings();
    const { loop, db } = await seededLoop();
    const started = deferred();
    live.streamCompletion = async function* hang(_request: ModelRequest, _endpoint: ModelEndpoint, signal?: AbortSignal) {
      started.resolve();
      await hangForever(signal);
      yield ["done", completionReply("nope")];
    };
    const created = await loop.runs.createRun("a_1", "hello");
    const queue = loop.events.subscribe(String(created.id));
    await started.promise;
    const cancelled = await loop.cancel(String(created.id));
    assert.ok(cancelled);
    assert.equal(cancelled.generating, false);
    const errors = db.run?.errors as Array<Record<string, unknown>>;
    assert.equal(errors[errors.length - 1]?.operation, "generation.cancelled");
    assert.ok(db.messages.every((row) => (row.payload as Record<string, unknown>).role !== "assistant"));
    const events: Array<[string, Record<string, unknown>]> = [];
    while (!queue.empty()) {
      events.push(await queue.get());
    }
    const errorEvent = events.find(([name]) => name === "run.error");
    assert.ok(errorEvent);
    assert.equal(errorEvent[1].operation, "generation.cancelled");
    restoreBindings();
  });

  test("provider_failure_is_error_without_assistant", async () => {
    restoreBindings();
    const { loop, db } = await seededLoop();
    live.streamCompletion = async function* boom() {
      yield await Promise.reject(new LLMError("request timed out"));
    };
    const created = await loop.runs.createRun("a_1", "hello");
    await waitTask(loop, String(created.id));
    const errors = db.run?.errors as Array<Record<string, unknown>>;
    assert.equal(errors[errors.length - 1]?.operation, "llm.complete");
    assert.ok(db.messages.every((row) => (row.payload as Record<string, unknown>).role !== "assistant"));
    assert.ok(!loop.generations.isGenerating(String(created.id)));
    restoreBindings();
  });

  test("reconcile_fills_unresolved_tool_calls", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    await loop.runs.createRun("a_1", null);
    db.messages.push({
      seq: 3,
      payload: {
        role: "assistant" as const,
        content: "",
        tool_calls: [{ id: "call_1", type: "function" as const, function: { name: "bash", arguments: "{}" } }],
      },
      metadata: { generation: 1 },
      created_at: new Date(),
    });
    await loop.reconcile();
    const tool = db.messages[db.messages.length - 1];
    assert.deepEqual(tool?.payload, {
      role: "tool",
      tool_call_id: "call_1",
      content: withRemainingToolCalls("ERROR: execution interrupted", 49),
    });
    assert.equal((tool?.metadata as Record<string, unknown>).error, "execution interrupted");
    assert.equal((tool?.metadata as Record<string, unknown>).generation, 1);
    assert.equal((tool?.metadata as Record<string, unknown>).remaining_tool_calls, 49);
  });

  test("hard_cancel_during_settlement_resolves_each_call_once", async () => {
    restoreBindings();
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      tools: [{ type: "function" as const, function: { name: "script_run", description: "", parameters: { type: "object" } } }],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    const started = deferred();
    const settling = deferred();
    const hang = abortableHang();
    const sandboxes = new FakeSandboxes();
    sandboxes.commands = {
      async run(_command: string, _opts?: unknown, handlers?: unknown) {
        const init = handlers as { onInit?: (init: { id?: string }) => unknown } | undefined;
        await init?.onInit?.({ id: "exec_1" });
        started.resolve();
        await hang.promise;
      },
      async interrupt(_executionId: string) {
        await settling.promise;
        hang.abort();
      },
    };
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    const originalOnCancel = loop.generator.recordCancel;
    loop.generator.recordCancel = async (...args) => {
      settling.resolve();
      await sleep(50);
      await originalOnCancel(...args);
    };
    live.cancelGraceMs = 0;
    await loop.scripts.create(scriptOperator, "a_1", "slow", "sleeps", "import time; time.sleep(30)");
    await loop.scripts.create(scriptOperator, "a_1", "two", "second", "print(2)");
    live.streamCompletion = fakeStream(db, [
      { id: "call_1", type: "function" as const, function: { name: "script_run", arguments: '{"name":"slow"}' } },
      { id: "call_2", type: "function" as const, function: { name: "script_run", arguments: '{"name":"two"}' } },
    ]);
    await loop.beginGeneration("r_1", "a_1");
    loop.generateInBackground("r_1", 1);
    await started.promise;
    const cancelled = await loop.cancel("r_1");
    assert.ok(cancelled);
    assert.equal(cancelled.generating, false);
    const toolIds = db.messages
      .filter((row) => (row.payload as Record<string, unknown>).role === "tool")
      .map((row) => (row.payload as Record<string, unknown>).tool_call_id);
    assert.deepEqual([...toolIds].sort(), ["call_1", "call_2"]);
    assert.deepEqual(
      (db.run.errors as Array<Record<string, unknown>>).map((entry) => entry.operation),
      ["generation.cancelled"],
    );
    restoreBindings();
  });

  test("cancel_resolves_remaining_tool_calls", async () => {
    restoreBindings();
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      tools: [{ type: "function" as const, function: { name: "script_run", description: "", parameters: { type: "object" } } }],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    const started = deferred();
    const interrupted: string[] = [];
    const hang = abortableHang();
    const sandboxes = new FakeSandboxes();
    sandboxes.commands = {
      async run(_command: string, _opts?: unknown, handlers?: unknown) {
        const init = handlers as { onInit?: (init: { id?: string }) => unknown } | undefined;
        await init?.onInit?.({ id: "exec_1" });
        started.resolve();
        await hang.promise;
      },
      async interrupt(executionId: string) {
        interrupted.push(executionId);
        hang.abort();
      },
    };
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    await loop.scripts.create(scriptOperator, "a_1", "slow", "sleeps", "import time; time.sleep(30)");
    await loop.scripts.create(scriptOperator, "a_1", "two", "second", "print(2)");
    live.streamCompletion = fakeStream(db, [
      { id: "call_1", type: "function" as const, function: { name: "script_run", arguments: '{"name":"slow"}' } },
      { id: "call_2", type: "function" as const, function: { name: "script_run", arguments: '{"name":"two"}' } },
    ]);
    await loop.beginGeneration("r_1", "a_1");
    loop.generateInBackground("r_1", 1);
    await started.promise;
    const cancelled = await loop.cancel("r_1");
    assert.ok(cancelled);
    assert.equal(cancelled.generating, false);
    assert.deepEqual(interrupted, ["exec_1"]);
    const toolContents = db.messages
      .filter((row) => (row.payload as Record<string, unknown>).role === "tool")
      .map((row) => (row.payload as Record<string, unknown>).content);
    assert.deepEqual(toolContents, [
      withRemainingToolCalls("ERROR: execution interrupted", 49),
      withRemainingToolCalls("ERROR: execution interrupted", 48),
    ]);
    const toolIds = new Set(
      db.messages
        .filter((row) => (row.payload as Record<string, unknown>).role === "tool")
        .map((row) => (row.payload as Record<string, unknown>).tool_call_id),
    );
    assert.deepEqual(toolIds, new Set(["call_1", "call_2"]));
    restoreBindings();
  });

  test("revoking execution cancels active work and refuses preparation and admission", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const policy = limitedPolicy({});
    const loop = makeLoop(new FakeDB({}), {}, tempDir("guilds-gen-"), {}, { policy });
    await loop.beginGeneration("r_1", "a_1");
    policy.standing = limitedPolicy({}, new PolicyError(402, "suspended")).standing;
    t.mock.timers.tick(30_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(loop.generations.isCancelled("r_1"), true);
    loop.endGeneration("r_1");
    await assert.rejects(loop.generations.runnableAgent("a_1"), PolicyError);
    await assert.rejects(loop.beginGeneration("r_2", "a_1"), PolicyError);
    assert.equal(loop.isAgentBusy("a_1"), false);
  });

  test("revoking execution cancels the running generations of two instances of one agent at once", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const policy = limitedPolicy({});
    const db = new FakeDB({});
    const second = { ...db.agent, instance_id: "a_1_i2", instance_ordinal: 2 };
    const getAgent = db.getAgent.bind(db);
    Object.assign(db, {
      getAgent: async (agentId: string, instanceId?: string | null) => (instanceId === "a_1_i2" ? second : getAgent(agentId)),
    });
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), {}, { policy });
    await loop.beginGeneration("r_1", "a_1", "a_1");
    await loop.beginGeneration("r_2", "a_1", "a_1_i2");
    assert.deepEqual([loop.generations.instanceOf("r_1"), loop.generations.instanceOf("r_2")], ["a_1", "a_1_i2"]);
    policy.standing = limitedPolicy({}, new PolicyError(402, "suspended")).standing;
    t.mock.timers.tick(30_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual([loop.generations.isCancelled("r_1"), loop.generations.isCancelled("r_2")], [true, true]);
    loop.endGeneration("r_1");
    loop.endGeneration("r_2");
    assert.equal(loop.isAgentBusy("a_1"), false);
  });

  test("cancelling one instance's run by its id leaves the sibling instance's run generating", async () => {
    const db = new FakeDB({});
    const second = { ...db.agent, instance_id: "a_1_i2", instance_ordinal: 2 };
    const getAgent = db.getAgent.bind(db);
    Object.assign(db, {
      getAgent: async (agentId: string, instanceId?: string | null) => (instanceId === "a_1_i2" ? second : getAgent(agentId)),
    });
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), {});
    // r_1 is the delivery, on the second instance; r_2 a direct run on the primary.
    await loop.beginGeneration("r_1", "a_1", "a_1_i2");
    await loop.beginGeneration("r_2", "a_1", "a_1");
    const cancelling = loop.cancelRun("r_1");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual([loop.generations.isCancelled("r_1"), loop.generations.isCancelled("r_2")], [true, false]);
    loop.endGeneration("r_1");
    await cancelling;
    assert.equal(loop.generations.isGenerating("r_2"), true, "the direct run on the other instance keeps generating");
    loop.endGeneration("r_2");
  });

  test("interrupting a group delivery on one instance leaves a routine's run on the other generating and its routine reserved", async () => {
    const db = new FakeDB({});
    const second = { ...db.agent, instance_id: "a_1_i2", instance_ordinal: 2 };
    const getAgent = db.getAgent.bind(db);
    Object.assign(db, {
      getAgent: async (agentId: string, instanceId?: string | null) => (instanceId === "a_1_i2" ? second : getAgent(agentId)),
    });
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), {});
    // r_2 is the routine's run, on the primary; r_1 the group delivery, on the second instance.
    await loop.beginGeneration("r_2", "a_1", "a_1", "sch_1");
    await loop.beginGeneration("r_1", "a_1", "a_1_i2");
    assert.equal(loop.generations.isScheduleReserved("sch_1"), true);
    const interrupting = loop.cancelRun("r_1");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual([loop.generations.isCancelled("r_1"), loop.generations.isCancelled("r_2")], [true, false]);
    loop.endGeneration("r_1");
    await interrupting;
    assert.equal(loop.generations.isGenerating("r_2"), true, "the routine's run keeps generating");
    assert.equal(loop.generations.isScheduleReserved("sch_1"), true, "and its routine stays reserved");
    await assert.rejects(loop.beginGeneration("r_3", "a_1", "a_1_i2", "sch_1"), "a second run of the routine is refused on the freed instance");
    loop.endGeneration("r_2");
    assert.equal(loop.generations.isScheduleReserved("sch_1"), false);
    assert.equal(loop.isAgentBusy("a_1"), false);
  });
});
