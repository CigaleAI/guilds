import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import * as generationMod from "../../src/generation/index.js";
import { generationLive } from "../../src/generation/completion.js";
import { PolicyError } from "../../src/policy/index.js";
import { ConflictError, RunLimitError, RunRequestError } from "../../src/generation/errors.js";
import { type ModelEndpoint, type ModelRequest } from "../../src/llm/completion.js";
import { withRemainingToolCalls } from "../../src/toolbox/index.js";
import { launcherCommand } from "../../src/scripts/materialise.js";
import { tempDir } from "../helpers/env.js";
import {
  completionReply,
  deferred,
  FakeDB,
  FakeSandboxes,
  fakeStream,
  guildDb,
  hangForever,
  makeLoop,
  seededLoop,
} from "../helpers/generation.js";
import { limitedPolicy } from "../helpers/policy.js";
import type { RunEvent } from "../../src/generation/events.js";
import { HOME, restoreBindings, scriptOperator, waitTask, withoutWorkspaceMeasure, workspaceMeasureCount } from "../helpers/generation-suite.js";

const live = generationLive;

after(restoreBindings);

/** What the loop publishes, each event with whether its run generates and `r_1`'s status the moment it is published. */
function publishedWithRunState(loop: generationMod.GenerationLoop, db: FakeDB) {
  const seen: Array<{ runId: string; event: RunEvent; generating: boolean; status: unknown }> = [];
  const publish = loop.events.publish.bind(loop.events);
  loop.events.publish = async (runId, ...event) => {
    seen.push({ runId, event, generating: loop.generations.isGenerating(runId), status: db.run.status });
    await publish(runId, ...event);
  };
  return seen;
}

describe("generation", { concurrency: 1 }, () => {
  test("sequential_tool_calls_are_stored_and_replayed", async () => {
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
    const sandboxes = new FakeSandboxes();
    const tmp = tempDir("guilds-gen-");
    const loop = makeLoop(db, {}, tmp, sandboxes);
    await loop.scripts.create(scriptOperator, "a_1", "one", "first", "print(1)");
    await loop.scripts.create(scriptOperator, "a_1", "two", "second", "print(2)");
    const calls = [
      { id: "call_1", type: "function" as const, function: { name: "script_run", arguments: '{"name":"one"}' } },
      { id: "call_2", type: "function" as const, function: { name: "script_run", arguments: '{"name":"two"}' } },
    ];
    live.streamCompletion = fakeStream(db, calls);
    await loop.generator.generate("r_1", 1);
    assert.deepEqual(sandboxes.created, [{ id: "mach_1", orgId: "org_1", box: "standard", cpu: 1, memoryMib: 2048 }]);
    assert.deepEqual(sandboxes.browser_starts, []);
    assert.ok(existsSync(path.join(tmp, "mach_1", "a_1", "scripts")));
    assert.equal(existsSync(path.join(tmp, "mach_1", "a_1", ".browser")), false, "a run without a browser has no profile");
    assert.deepEqual(withoutWorkspaceMeasure(sandboxes.commands.commands), [
      launcherCommand(HOME, "one"),
      launcherCommand(HOME, "two"),
    ]);
    assert.equal(workspaceMeasureCount(sandboxes.commands.commands), 1, "the helper's answer is no size, so the machine is not measured");
    const toolRows = db.messages.filter(
      (row) => (row.payload as Record<string, unknown>).role === "tool",
    );
    const toolPayloads = toolRows.map((row) => row.payload as Record<string, unknown>);
    assert.deepEqual(
      toolPayloads.map((item) => item.content),
      [
        withRemainingToolCalls(`ok:${launcherCommand(HOME, "one")}`, 49),
        withRemainingToolCalls(`ok:${launcherCommand(HOME, "two")}`, 48),
      ],
    );
    assert.deepEqual(
      toolRows.map((row) => (row.metadata as Record<string, unknown>).remaining_tool_calls),
      [49, 48],
    );
    assert.deepEqual(
      toolPayloads.map((item) => item.tool_call_id),
      ["call_1", "call_2"],
    );
    assert.equal(db.llm_histories.length, 2);
    assert.deepEqual(db.llm_histories[1]?.slice(-2), toolPayloads);
    assert.equal(db.llm_histories[1]?.at(-2), toolPayloads[0]);
    assert.deepEqual(db.run.errors, []);
    restoreBindings();
  });

  test("tool_call_limit_completes_the_run", async () => {
    restoreBindings();
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      max_tool_calls: 1,
      max_input_tokens: 100000,
      tools: [{ type: "function" as const, function: { name: "script_run", description: "", parameters: { type: "object" } } }],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    const tmp = tempDir("guilds-gen-");
    const loop = makeLoop(db, {}, tmp, new FakeSandboxes());
    await loop.scripts.create(scriptOperator, "a_1", "one", "first", "print(1)");
    const call = {
      id: "call_1",
      type: "function" as const,
      function: { name: "script_run", arguments: '{"name":"one"}' },
    };
    live.streamCompletion = async function* keepCalling(options: {
      messages: Array<Record<string, unknown>>;
    }) {
      db.llm_histories.push([...options.messages]);
      yield [
        "done" as const,
        {
          payload: { role: "assistant" as const, content: "", tool_calls: [call] },
          metadata: {
            usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 },
            latency_ms: 1,
            finish_reason: "tool_calls",
            model: "test",
            response_id: "c1",
            provider_request_id: null,
            cost_usd: 0.0,
            cost_source: "catalog" as const,
          },
        },
      ];
    };
    await loop.generator.generate("r_1", 1);
    const toolPayloads = db.messages
      .filter((row) => (row.payload as Record<string, unknown>).role === "tool")
      .map((row) => row.payload as Record<string, unknown>);
    assert.equal(toolPayloads.length, 1);
    assert.ok(String(toolPayloads[0]?.content).endsWith("remaining_tool_calls: 0"));
    assert.equal(db.llm_histories.length, 1);
    assert.equal(db.run.status, "completed");
    const errors = db.run.errors as Array<Record<string, unknown>>;
    assert.equal(errors[errors.length - 1]?.operation, "generation.max_tool_calls");
    assert.match(String(errors[errors.length - 1]?.message), /Start a new run/);
    restoreBindings();
  });

  test("input_token_limit_completes_the_run", async () => {
    restoreBindings();
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      max_tool_calls: 50,
      max_input_tokens: 8,
      tools: [],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    live.countInputTokens = async () => 9;
    live.streamCompletion = async function* shouldNotRun() {
      yield await Promise.reject(new Error("model should not be called"));
    };
    await loop.generator.generate("r_1", 1);
    assert.ok(db.messages.every((row) => (row.payload as Record<string, unknown>).role !== "assistant"));
    assert.equal(db.run.status, "completed");
    const errors = db.run.errors as Array<Record<string, unknown>>;
    assert.equal(errors[errors.length - 1]?.operation, "generation.max_input_tokens");
    assert.match(String(errors[errors.length - 1]?.message), /Start a new run/);
    restoreBindings();
  });

  test("projects large previous-generation tool results before the model call", async () => {
    restoreBindings();
    const large = "x".repeat(3000);
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      max_tool_calls: 50,
      max_input_tokens: 100000,
      keep_tool_result_generations: 1,
      tools: [],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    db.messages.push(
      {
        id: 3,
        seq: 2,
        payload: {
          role: "assistant" as const,
          content: "",
          tool_calls: [{ id: "c1", type: "function" as const, function: { name: "note_get", arguments: "{}" } }],
        },
        metadata: { generation: 1 },
        created_at: new Date(),
      },
      {
        id: 4,
        seq: 3,
        payload: { role: "tool", tool_call_id: "c1", content: large },
        metadata: { generation: 1, tool_name: "note_get" },
        created_at: new Date(),
      },
      {
        id: 5,
        seq: 4,
        payload: { role: "user", content: "continue" },
        metadata: { generation: 2, source: "ui" },
        created_at: new Date(),
      },
    );
    const seen: Array<Record<string, unknown>> = [];
    live.streamCompletion = async function* capture(options: { messages: Array<Record<string, unknown>> }) {
      seen.push(...options.messages);
      yield ["done", completionReply("ok")];
    };
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    await loop.generator.generate("r_1", 2);
    const tool = seen.find((item) => item.role === "tool");
    assert.match(String(tool?.content), /"stub":true/);
    assert.match(String(tool?.content), /note_get/);
    assert.doesNotMatch(String(tool?.content), /xxx/);
    const stored = db.messages.find((row) => row.seq === 3);
    assert.equal((stored?.payload as Record<string, unknown>).content, large);
    restoreBindings();
  });

  test("add_message_rejects_ended_run", async () => {
    const db = new FakeDB({
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      max_tool_calls: 50,
      max_input_tokens: 100000,
      tools: [],
      secrets: [],
    });
    db.run.status = "completed";
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    await assert.rejects(() => loop.addMessage("r_1", "hello"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /resume it to continue/);
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("resume_reopens_a_completed_run", async () => {
    const db = new FakeDB({
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      max_tool_calls: 50,
      max_input_tokens: 100000,
      tools: [],
      secrets: [],
    });
    db.run.status = "completed";
    db.run.kind = "group";
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    const view = await loop.resumeRun("r_1");
    assert.equal(view.status, "active");
    assert.equal(db.run.status, "active");
    assert.equal(typeof (db.run.metadata as Record<string, unknown>).resumed_at, "string");
    loop.generateInBackground = () => undefined;
    await loop.addMessage("r_1", "keep going");
    const last = db.messages[db.messages.length - 1];
    assert.equal((last?.payload as Record<string, unknown>).content, "keep going");
  });

  test("resume_rejects_a_capped_run", async () => {
    const db = new FakeDB({
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      max_tool_calls: 50,
      max_input_tokens: 100000,
      tools: [],
      secrets: [],
    });
    db.run.status = "completed";
    db.run.errors = [{ operation: "generation.max_tool_calls", message: "Tool call limit reached. Start a new run to continue." }];
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    await assert.rejects(() => loop.resumeRun("r_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /tool or token cap/);
      assert.equal(error.status, 409);
      return true;
    });
    assert.equal(db.run.status, "completed");
  });

  test("resumed_schedule_run_stays_active", async () => {
    restoreBindings();
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      max_tool_calls: 50,
      max_input_tokens: 100000,
      tools: [],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    db.run.kind = "schedule";
    db.run.metadata = { resumed_at: "2026-01-01T00:00:00.000Z" };
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    live.streamCompletion = async function* reply() {
      yield ["done", completionReply("ok")];
    };
    await loop.generator.generate("r_1", 1);
    assert.equal(db.run.status, "active");
    restoreBindings();
  });

  test("reconcile_leaves_a_resumed_group_run_active", async () => {
    const db = new FakeDB({});
    db.run.kind = "group";
    db.run.metadata = { resumed_at: "2026-01-01T00:00:00.000Z" };
    db.run.group_chat_through_seq = 4;
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    await loop.reconcile();
    assert.equal(db.run.status, "active");
    assert.deepEqual(db.run.errors, []);
  });

  test("agent_lock_serializes_generations", async () => {
    const loop = makeLoop(
      guildDb(["a_1", "a_2"]),
      {},
      tempDir("guilds-gen-"),
      {},
    );
    await assert.rejects(loop.beginGeneration("r_1", "missing"), RunRequestError);
    await loop.beginGeneration("r_1", "a_1");
    await assert.rejects(() => loop.beginGeneration("r_2", "a_1"), (error: unknown) => {
      assert.ok(error instanceof ConflictError);
      assert.match(error.message, /already generating/);
      return true;
    });
    await loop.beginGeneration("r_3", "a_2");
    loop.endGeneration("r_1");
    await loop.beginGeneration("r_2", "a_1");
  });

  test("reasoning_streams_as_its_own_event_and_lands_in_assistant_metadata", async () => {
    restoreBindings();
    const { loop, db } = await seededLoop();
    live.streamCompletion = async function* thinks() {
      yield ["reasoning", "weigh "];
      yield ["reasoning", "options"];
      yield ["delta", "ok"];
      const reply = completionReply("ok");
      yield ["done", { ...reply, metadata: { ...reply.metadata, reasoning: "weigh options" } }];
    };
    const published: Array<[string, Record<string, unknown>]> = [];
    const publish = loop.events.publish.bind(loop.events);
    loop.events.publish = async (runId, ...event) => {
      published.push(event);
      await publish(runId, ...event);
    };
    const created = await loop.runs.createRun("a_1", "hello");
    await waitTask(loop, String(created.id));
    assert.deepEqual(
      published.filter(([event]) => event === "assistant.reasoning.delta").map(([, data]) => data.text),
      ["weigh ", "options"],
    );
    assert.deepEqual(
      published.filter(([event]) => event === "assistant.delta").map(([, data]) => data.text),
      ["ok"],
    );
    const assistant = db.messages.find((row) => (row.payload as Record<string, unknown>).role === "assistant");
    assert.ok(assistant);
    assert.equal((assistant.metadata as Record<string, unknown>).reasoning, "weigh options");
    assert.equal("reasoning" in (assistant.payload as Record<string, unknown>), false);
    restoreBindings();
  });

  test("a provider the organisation has not connected fails the model call before streaming", async () => {
    const db = new FakeDB({});
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), {}, {
      credentials: { modelCredentials: async () => null },
    });
    await loop.beginGeneration("r_1", "a_1");
    await assert.rejects(
      () =>
        loop.completion.complete("r_1", {
          model: "xai/grok-5",
          messages: [],
          temperature: 0,
          max_tokens: 8,
          tools: null,
        }),
      (error: unknown) => {
        assert.ok(error instanceof RunLimitError);
        assert.equal(error.operation, "generation.model_key");
        assert.match(error.message, /connect a xAI key on Model keys/);
        return true;
      },
    );
  });

  test("a policy refusal from the credentials fails the model call with its message", async () => {
    const db = new FakeDB({});
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), {}, {
      credentials: {
        modelCredentials: async () => {
          throw new PolicyError(402, "budget exhausted: top up to continue");
        },
      },
    });
    await loop.beginGeneration("r_1", "a_1");
    await assert.rejects(
      () =>
        loop.completion.complete("r_1", {
          model: "openrouter/openai/gpt-5.6-luna",
          messages: [],
          temperature: 0,
          max_tokens: 8,
          tools: null,
        }),
      (error: unknown) => {
        assert.ok(error instanceof RunLimitError);
        assert.equal(error.operation, "generation.model_credentials");
        assert.equal(error.message, "budget exhausted: top up to continue");
        return true;
      },
    );
  });

  test("the credentials' usage callback hears each completion and never fails the run", async () => {
    const db = new FakeDB({});
    const heard: Array<Record<string, unknown>> = [];
    const seen: Array<Record<string, unknown>> = [];
    live.streamCompletion = async function* stream(_request: ModelRequest, endpoint: ModelEndpoint) {
      seen.push({ apiKey: endpoint.apiKey, baseURL: endpoint.baseURL });
      yield ["delta", "hi"];
      yield ["done", completionReply("hi")];
    };
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), {}, {
      credentials: {
        modelCredentials: async () => ({
          apiKey: "org-key",
          baseURL: "http://127.0.0.1:1/v1",
          onUsage: async (usage) => {
            heard.push(usage as unknown as Record<string, unknown>);
            throw new Error("accounting is down");
          },
        }),
      },
    });
    await loop.beginGeneration("r_1", "a_1");
    const completion = await loop.completion.complete("r_1", {
      model: "openrouter/openai/gpt-5.6-luna",
      messages: [],
      temperature: 0,
      max_tokens: 8,
      tools: null,
    });
    assert.equal(completion.payload.content, "hi");
    assert.deepEqual(seen, [{ apiKey: "org-key", baseURL: "http://127.0.0.1:1/v1" }]);
    assert.equal(heard.length, 1);
    assert.equal(heard[0]?.run_id, "r_1");
    assert.equal(heard[0]?.model, "openrouter/openai/gpt-5.6-luna");
    assert.equal(heard[0]?.cost_source, "unavailable");
    restoreBindings();
  });

  test("an organisation the policy bars fails the model call before streaming", async () => {
    const db = new FakeDB({});
    const policy = limitedPolicy({});
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), {}, { policy });
    await loop.beginGeneration("r_1", "a_1");
    policy.standing = limitedPolicy({}, new PolicyError(402, "subscription required: the trial has ended")).standing;
    await assert.rejects(
      () =>
        loop.completion.complete("r_1", {
          model: "openrouter/openai/gpt-5.6-luna",
          messages: [],
          temperature: 0,
          max_tokens: 8,
          tools: null,
        }),
      (error: unknown) => {
        assert.ok(error instanceof RunLimitError);
        assert.equal(error.operation, "generation.subscription");
        assert.equal(error.message, "subscription required: the trial has ended");
        return true;
      },
    );
  });

  test("finished_is_published_after_the_run_is_completed_and_released", async () => {
    restoreBindings();
    const db = new FakeDB({});
    db.run.kind = "schedule";
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    live.streamCompletion = async function* reply() {
      yield ["done", completionReply("ok")];
    };
    const seen = publishedWithRunState(loop, db);
    await loop.beginGeneration("r_1", "a_1");
    loop.generateInBackground("r_1", 1);
    await waitTask(loop, "r_1");
    assert.deepEqual(seen.at(-1), {
      runId: "r_1",
      event: ["generation.finished", { generation: 1, standing: "completed" }],
      generating: false,
      status: "completed",
    });
    restoreBindings();
  });

  test("a_capped_run_announces_its_cancelled_wake_up_before_it_finishes", async () => {
    restoreBindings();
    const db = new FakeDB({});
    db.run.kind = "schedule";
    db.run.errors = [
      { at: "2026-01-01T00:00:00.000Z", generation: 1, operation: "generation.max_tool_calls", error_type: "RunLimitError", message: "limit" },
    ];
    db.cancelRunWake = async () => ({
      id: "wk_1",
      run_id: "r_1",
      agent_id: "a_1",
      due_at: "2026-01-01T00:05:00.000Z",
      message: null,
      state: "cancelled",
      cancel_reason: "limit",
      set_tool_call_id: "call_1",
      created_at: "2026-01-01T00:00:00.000Z",
      fired_at: null,
    });
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    live.streamCompletion = async function* reply() {
      yield ["done", completionReply("ok")];
    };
    const seen = publishedWithRunState(loop, db);
    await loop.beginGeneration("r_1", "a_1");
    loop.generateInBackground("r_1", 1);
    await waitTask(loop, "r_1");
    assert.deepEqual(
      seen.slice(-3).map(({ event: [name, data] }) => (name === "run.error" ? `${name} ${data.operation}` : name)),
      ["run.wake.changed", "run.error wake.cancelled", "generation.finished"],
    );
    assert.deepEqual(seen.at(-1)?.event, ["generation.finished", { generation: 1, standing: "capped" }]);
    restoreBindings();
  });

  test("a_failed_cancel_settlement_still_finishes_the_stream", async () => {
    restoreBindings();
    const db = new FakeDB({});
    const appendRunError = db.appendRunError.bind(db);
    db.appendRunError = (runId, entry, now) =>
      entry.operation === "generation.cancelled"
        ? Promise.reject(new Error("database went away"))
        : appendRunError(runId, entry, now);
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    const started = deferred();
    live.streamCompletion = async function* hang(_request: ModelRequest, _endpoint: ModelEndpoint, signal?: AbortSignal) {
      started.resolve();
      await hangForever(signal);
      yield ["done", completionReply("nope")];
    };
    const seen = publishedWithRunState(loop, db);
    await loop.beginGeneration("r_1", "a_1");
    loop.generateInBackground("r_1", 1);
    await started.promise;
    await loop.cancel("r_1");
    assert.deepEqual(seen.at(-1), {
      runId: "r_1",
      event: ["generation.finished", { generation: 1, standing: "open" }],
      generating: false,
      status: "active",
    });
    restoreBindings();
  });

  test("a_failed_run_completion_still_finishes_the_stream_and_throws", async () => {
    restoreBindings();
    const db = new FakeDB({});
    db.run.kind = "schedule";
    db.completeRun = () => Promise.reject(new Error("database went away"));
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    live.streamCompletion = async function* reply() {
      yield ["done", completionReply("ok")];
    };
    const seen = publishedWithRunState(loop, db);
    await loop.beginGeneration("r_1", "a_1");
    await assert.rejects(loop.generator.generate("r_1", 1), /database went away/);
    assert.deepEqual(seen.at(-1), {
      runId: "r_1",
      event: ["generation.finished", { generation: 1, standing: "waiting" }],
      generating: false,
      status: "active",
    });
    restoreBindings();
  });
});
