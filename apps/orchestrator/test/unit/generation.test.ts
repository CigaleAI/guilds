import { asInstanceId, type InstanceId } from "../../src/lib/instance-ids.js";
import type { ScheduleOccurrence } from "../../src/db/runs.js";
import assert from "node:assert/strict";
import { PLATFORM_SEED_TOOLS } from "../../src/access/runtime.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RunError } from "../../src/db/schema/index.js";
import { after, describe, test } from "node:test";
import { DeliveryBusyError } from "../../src/groupchat/delivery.js";
import { CONTEXT_HISTORY_LIMIT } from "../../src/groupchat/history.js";
import { operatorActor } from "../../src/artifacts/actors.js";
import * as generationMod from "../../src/generation/index.js";
import { generationLive } from "../../src/generation/completion.js";
import { PolicyError } from "../../src/policy/index.js";
import { SandboxError } from "../../src/sandbox/sdk.js";
import { MountedWorkspace } from "../../src/sandbox/workspace.js";
import { ConflictError, RunLimitError, RunRequestError, SandboxStoppedError } from "../../src/generation/errors.js";
import { pendingToolCalls } from "../../src/generation/tool-calls.js";
import { LLMError, type ModelEndpoint, type ModelRequest } from "../../src/llm/completion.js";
import { TokenCountError } from "../../src/llm/token-counter.js";
import { sleep } from "../../src/lib/event.js";
import { NotesStore } from "../../src/notes/store.js";
import { nextRunAt } from "../../src/schedules/cron.js";
import { NOTE_TOOLS } from "../../src/seed/catalog.js";
import { schemasFor, withRemainingToolCalls } from "../../src/toolbox/index.js";
import { SCRIPT_TOOLS } from "../../src/toolbox/script.js";
import { SCRIPT_ARGS_ENV, launcherCommand } from "../../src/scripts/materialise.js";
import { createTypeSafeClient } from "../../src/typesafe/client.js";
import { createGroupRouter } from "../../src/typesafe/group.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import {
  abortableHang,
  AGENT_CONFIG,
  agentConfig,
  agentRow,
  AGENT_MACHINE,
  completionReply,
  deferred,
  FakeCommands,
  FakeDB,
  FakeSandboxes,
  fakeStream,
  guildDb,
  QUIET_LIFECYCLE,
  guildNotes,
  hangForever,
  liveSecret,
  makeLoop,
  parsedState,
  RecordingDB as _RecordingDB,
  scheduleRow,
  seededLoop,
} from "../helpers/generation.js";
import { limitedPolicy } from "../helpers/policy.js";
import { noteRowAt } from "../helpers/artifacts.js";
import { MemoryMcpDatabase } from "../helpers/mcp-database.js";
import { connectionRow, serverRow } from "../helpers/servers.js";
import type { McpConnectionRow } from "../../src/db/mcp.js";
import type { RunEvent } from "../../src/generation/events.js";
import { McpPool, type RemoteCall } from "../../src/mcp/pool.js";

const HOME = "/home/a_1";

const live = generationLive;
const originalStream = live.streamCompletion;
const originalCount = live.countInputTokens;
const scriptOperator = operatorActor({
  orgId: "org_home",
  actorId: "user_1",
  actorName: "test operator",
  guildId: "g_1",
  agentId: "a_1",
});
const originalGrace = live.cancelGraceMs;
const originalShutdown = live.shutdownTimeoutMs;

after(() => {
  live.streamCompletion = originalStream;
  live.countInputTokens = originalCount;
  live.cancelGraceMs = originalGrace;
  live.shutdownTimeoutMs = originalShutdown;
});

function platformBindings(): Array<Record<string, unknown>> {
  return PLATFORM_SEED_TOOLS.map((name) => ({
    id: `bind_${name}`,
    catalog_kind: "native_tool",
    catalog_id: name,
    scope: "platform",
    scope_id: null,
    enabled: true,
    connection_id: null,
  }));
}

function restoreBindings(): void {
  live.streamCompletion = originalStream;
  live.countInputTokens = originalCount;
  live.cancelGraceMs = originalGrace;
  live.shutdownTimeoutMs = originalShutdown;
}

/** A pool whose database holds the connected Notion login `conn_u`, answering each remote call with `answer`. */
function notionPool(answer: (connection: McpConnectionRow, call: RemoteCall) => Promise<string>): McpPool {
  const database = new MemoryMcpDatabase();
  database.connections = [connectionRow({ id: "conn_u", mcp_server_id: "mcp_notion" })];
  database.servers = [serverRow("notion", { id: "mcp_notion" })];
  const pool = new McpPool(database);
  pool.call = async (connection, _server, call) => answer(connection, call);
  return pool;
}

function withoutWorkspaceMeasure(commands: unknown): string[] {
  return (commands as string[]).filter((command) => !command.includes("guilds-code"));
}

function workspaceMeasureCount(commands: unknown): number {
  return (commands as string[]).filter((command) => command.includes("guilds-code")).length;
}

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

async function waitTask(
  loop: generationMod.GenerationLoop,
  runId: string,
  timeoutMs = 2000,
): Promise<void> {
  const task = loop.generations.task(runId);
  if (!task) {
    return;
  }
  await Promise.race([
    task,
    sleep(timeoutMs).then(() => {
      throw new Error(`timed out waiting for ${runId}`);
    }),
  ]);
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

  test("reconcile_records_the_interruption_on_the_run's_latest_generation", async () => {
    const db = new FakeDB({});
    db.run.kind = "schedule";
    db.messages.push({
      id: 9,
      seq: 9,
      payload: { role: "user", content: "wake" },
      metadata: { generation: 2, source: "wake" },
      created_at: new Date(),
    });
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    await loop.reconcile();
    assert.equal(db.run.status, "completed");
    const [interruption] = db.run.errors as RunError[];
    assert.deepEqual([interruption?.operation, interruption?.generation], ["generation.interrupted", 2]);
  });

  test("mcp_tool_call_dispatches_to_pool", async () => {
    restoreBindings();
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      tools: [{ type: "function" as const, function: { name: "notion_search", description: "", parameters: { type: "object" } } }],
      mcp: [
        {
          connection_id: "conn_u",
          server_id: "mcp_notion",
          slug: "notion",
          tools: [{ name: "notion_search", remote_name: "search" }],
        },
      ],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    db.mcp_connection = { id: "conn_u", mcp_server_id: "mcp_notion", status: "connected" };
    db.mcp_server = { id: "mcp_notion", slug: "notion" };
    const calls: Array<[string, string, Record<string, unknown>]> = [];
    const pool = notionPool(async (connection, call) => {
      calls.push([connection.id, call.tool, call.arguments]);
      return "page found";
    });
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes(), { mcp: pool });
    live.streamCompletion = fakeStream(db, [
      { id: "call_1", type: "function" as const, function: { name: "notion_search", arguments: '{"query":"notes"}' } },
    ]);
    await loop.generator.generate("r_1", 1);
    assert.deepEqual(calls, [["conn_u", "search", { query: "notes" }]]);
    const tool = db.messages
      .filter((row) => (row.payload as Record<string, unknown>).role === "tool")
      .map((row) => row.payload);
    assert.deepEqual(tool, [
      {
        role: "tool",
        tool_call_id: "call_1",
        content: withRemainingToolCalls("page found", 49),
      },
    ]);
    restoreBindings();
  });

  test("mcp_tokens_redact_but_never_reach_sandbox_env", async () => {
    restoreBindings();
    process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
    const { encryptPayload } = await import("../../src/credentials/crypto.js");
    const [ciphertext, nonce] = encryptPayload({
      access_token: "tok-access",
      refresh_token: "tok-refresh",
    });
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      tools: [{ type: "function" as const, function: { name: "notion_search", description: "", parameters: { type: "object" } } }],
      mcp: [
        {
          connection_id: "conn_u",
          server_id: "mcp_notion",
          slug: "notion",
          tools: [{ name: "notion_search", remote_name: "search" }],
        },
      ],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    db.mcp_connection = {
      id: "conn_u",
      mcp_server_id: "mcp_notion",
      status: "connected",
      ciphertext,
      nonce,
    };
    db.mcp_server = { id: "mcp_notion", slug: "notion" };
    const pool = notionPool(async () => "token is tok-access and tok-refresh");
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { mcp: pool });
    live.streamCompletion = fakeStream(db, [
      { id: "call_1", type: "function" as const, function: { name: "notion_search", arguments: "{}" } },
    ]);
    await loop.generator.generate("r_1", 1);
    assert.equal(sandboxes.created.length, 1);
    const tool = db.messages
      .filter((row) => (row.payload as Record<string, unknown>).role === "tool")
      .map((row) => row.payload as Record<string, unknown>);
    assert.equal(
      tool[0]?.content,
      withRemainingToolCalls(
        "token is [REDACTED:mcp_conn_u_access_token] and [REDACTED:mcp_conn_u_refresh_token]",
        49,
      ),
    );
    restoreBindings();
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

  test("secret_change_resyncs_active_runs_and_replaces_no_container", async () => {
    const db = new FakeDB({});
    db.active_secret_agent_ids = ["a_1"];
    const synced: string[] = [];
    db.listRuns = async (agentId: string) => {
      synced.push(agentId);
      return [];
    };
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    await loop.secrets.secretChanged("sec_1");
    assert.deepEqual(synced, ["a_1"]);
    assert.deepEqual(sandboxes.destroyed, []);
  });

  test("machine_change_destroys_an_idle_container_and_waits_for_a_busy_one", async () => {
    const db = new FakeDB({});
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    await loop.machines.machineChanged("mach_2");
    assert.deepEqual(sandboxes.destroyed, ["mach_2"]);
    assert.ok(!loop.machines.stale.has("mach_2"));
    await loop.beginGeneration("r_1", "a_1");
    await loop.machines.machineChanged("mach_1");
    assert.deepEqual(sandboxes.destroyed, ["mach_2"], "a busy machine keeps its container");
    assert.ok(loop.machines.stale.has("mach_1"));
    loop.endGeneration("r_1");
    await sleep(10);
    assert.deepEqual(sandboxes.destroyed, ["mach_2", "mach_1"], "the last generation on it ends");
    assert.ok(!loop.machines.stale.has("mach_1"));
  });

  test("idle_timeout_stops_the_machine", async () => {
    const db = new FakeDB({});
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 20 });
    await loop.beginGeneration("r_1", "a_1");
    loop.endGeneration("r_1");
    assert.ok(loop.machines.idle.has("mach_1"));
    await loop.machines.idle.get("mach_1")?.promise;
    assert.deepEqual(sandboxes.destroyed, ["mach_1"]);
    assert.ok(!loop.machines.idle.has("mach_1"));
  });

  test("a_machine_stays_up_while_another_agent_on_it_generates", async () => {
    const db = new FakeDB({});
    const other = { ...db.agent, id: "a_2", instance_id: asInstanceId("a_2"), machine_slot: 1 };
    const getAgent = db.getAgent.bind(db);
    db.getAgent = async (agentId: string) => (agentId === "a_2" ? other : getAgent(agentId));
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 20 });
    await loop.beginGeneration("r_1", "a_1");
    await loop.beginGeneration("r_2", "a_2");
    loop.endGeneration("r_1");
    assert.ok(!loop.machines.idle.has("mach_1"), "a_2 still generates on mach_1");
    assert.ok(loop.generations.isMachineBusy("mach_1"));
    loop.endGeneration("r_2");
    await loop.machines.idle.get("mach_1")?.promise;
    assert.deepEqual(sandboxes.destroyed, ["mach_1"]);
  });

  test("idle_timeout_is_cancelled_by_next_generation", async () => {
    const db = new FakeDB({});
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 50 });
    await loop.beginGeneration("r_1", "a_1");
    loop.endGeneration("r_1");
    const armed = loop.machines.idle.get("mach_1");
    assert.ok(armed);
    await loop.beginGeneration("r_2", "a_1");
    assert.ok(armed.abort.signal.aborted);
    assert.ok(!loop.machines.idle.has("mach_1"));
    await armed.promise;
    assert.deepEqual(sandboxes.destroyed, []);
    loop.endGeneration("r_2");
    loop.machines.cancelIdle("mach_1");
  });

  test("reconcile_starts_idle_timer_for_running_machines", async () => {
    const db = new FakeDB({});
    db.listActiveRuns = async () => [];
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 20 });
    await loop.reconcile();
    assert.ok(loop.machines.idle.has("mach_1"));
    await loop.machines.idle.get("mach_1")?.promise;
    assert.deepEqual(sandboxes.destroyed, ["mach_1"]);
  });

  test("delete_agent_purges_its_home_and_rows_and_leaves_the_machine_up", async () => {
    const tmp = tempDir("guilds-gen-");
    const workspace = path.join(tmp, "mach_1", "a_1");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(workspace, "scratch.txt"), "keep-me-not");
    mkdirSync(path.join(tmp, "mach_1", "a_2"));
    const deleted: Array<[string, string, string]> = [];
    const notes = {
      async deleteAgent(orgSlug: string, guildName: string, name: string) {
        deleted.push([orgSlug, guildName, name]);
      },
    };
    const purged: string[] = [];
    const db = {
      ...QUIET_LIFECYCLE,
      async getAgent(agentId: string) {
        return agentId === "a_1"
          ? { id: "a_1", instance_id: "a_1", name: "researcher", guild_name: "research", org_slug: "acme", config: AGENT_CONFIG, ...AGENT_MACHINE }
          : null;
      },
      async deleteAgent(agentId: string) {
        purged.push(agentId);
      },
    };
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, notes, tmp, sandboxes);
    await loop.deleteAgent("a_1");
    assert.deepEqual(sandboxes.destroyed, []);
    assert.deepEqual(sandboxes.stopped, [{ agentId: "a_1", what: "purge" }]);
    assert.deepEqual(deleted, [["acme", "research", "researcher"]]);
    assert.deepEqual(purged, ["a_1"]);
    assert.ok(!existsSync(workspace));
    assert.ok(existsSync(path.join(tmp, "mach_1", "a_2")), "another agent's home stays");
  });

  test("delete_agent_conflicts_while_generating", async () => {
    const db = guildDb(["a_1"]);
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    await loop.beginGeneration("r_1", "a_1");
    await assert.rejects(() => loop.deleteAgent("a_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /already generating/);
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("delete_guild_purges_members_and_rows", async () => {
    const tmp = tempDir("guilds-gen-");
    for (const agentId of ["a_1", "a_2"]) {
      const workspace = path.join(tmp, "mach_1", agentId);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(path.join(workspace, "scratch.txt"), "keep-me-not");
    }
    const db = guildDb(["a_1", "a_2"]);
    const notes = guildNotes();
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, notes, tmp, sandboxes);
    await loop.deleteGuild("guild_1");
    assert.deepEqual(sandboxes.destroyed, []);
    assert.deepEqual(
      sandboxes.stopped.map((item) => item.agentId),
      ["a_1", "a_2"],
    );
    assert.deepEqual(notes.deleted, [["acme", "research"]]);
    assert.deepEqual(db.purged, ["guild_1"]);
    assert.ok(!existsSync(path.join(tmp, "mach_1", "a_1")));
    assert.ok(!existsSync(path.join(tmp, "mach_1", "a_2")));
    assert.ok(!loop.isDeletingGuild("guild_1"));
  });

  test("delete_guild_whose_second_agent_does_not_stop_keeps_every_home_and_row_then_retries", async () => {
    const tmp = tempDir("guilds-gen-");
    for (const agentId of ["a_1", "a_2"]) {
      const workspace = path.join(tmp, "mach_1", agentId);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(path.join(workspace, "scratch.txt"), agentId);
    }
    const db = guildDb(["a_1", "a_2"]);
    const notes = guildNotes();
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    let stops = false;
    const stop = sandboxes.purgeAgent.bind(sandboxes);
    sandboxes.purgeAgent = async (sandbox, seat) => {
      if (seat.agentId === "a_2" && !stops) {
        throw new SandboxError("agent-stop failed");
      }
      return stop(sandbox, seat);
    };
    const loop = makeLoop(db, notes, tmp, sandboxes);
    await assert.rejects(() => loop.deleteGuild("guild_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.equal(error.status, 503);
      assert.match(error.detail, /guild was not deleted/);
      return true;
    });
    for (const agentId of ["a_1", "a_2"]) {
      assert.equal(readFileSync(path.join(tmp, "mach_1", agentId, "scratch.txt"), "utf8"), agentId, "no home goes");
    }
    assert.deepEqual(db.purged, [], "the guild's rows, with their slots, stay");
    assert.deepEqual(notes.deleted, []);
    assert.ok(!loop.isDeletingGuild("guild_1"), "the guild is released for a retry");

    stops = true;
    await loop.deleteGuild("guild_1");
    assert.deepEqual(db.purged, ["guild_1"]);
    assert.deepEqual(notes.deleted, [["acme", "research"]]);
    for (const agentId of ["a_1", "a_2"]) {
      assert.ok(!existsSync(path.join(tmp, "mach_1", agentId)));
    }
  });

  test("delete_guild_whose_second_home_is_not_removed_is_503_keeps_rows_and_slots_then_retries", async () => {
    const tmp = tempDir("guilds-gen-");
    for (const agentId of ["a_1", "a_2"]) {
      const workspace = path.join(tmp, "mach_1", agentId);
      mkdirSync(workspace, { recursive: true });
      writeFileSync(path.join(workspace, "scratch.txt"), agentId);
    }
    const db = guildDb(["a_1", "a_2"]);
    const notes = guildNotes();
    const failing = { on: true };
    class Busy extends MountedWorkspace {
      override async remove(id: InstanceId): Promise<void> {
        if (failing.on && id === "a_2") {
          throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" });
        }
        await super.remove(id);
      }
    }
    const sandboxes = Object.assign(new FakeSandboxes(), { workspace: async (id: string) => new Busy(tmp, id) });
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, notes, tmp, sandboxes);
    await assert.rejects(() => loop.deleteGuild("guild_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.equal(error.status, 503);
      assert.match(error.detail, /homes already removed stay gone: retry the deletion/);
      return true;
    });
    assert.ok(!existsSync(path.join(tmp, "mach_1", "a_1")), "the home removed before the failure stays gone");
    assert.equal(readFileSync(path.join(tmp, "mach_1", "a_2", "scratch.txt"), "utf8"), "a_2");
    assert.deepEqual(db.purged, [], "the guild's rows, with their slots, stay");
    assert.deepEqual(await db.listAgents("guild_1"), [{ id: "a_1" }, { id: "a_2" }]);
    assert.equal((await db.getAgent?.("a_1"))?.machine_slot, 0);
    assert.equal((await db.getAgent?.("a_2"))?.machine_slot, 1);
    assert.deepEqual(notes.deleted, []);
    assert.equal(loop.isDeletingGuild("guild_1"), false, "the guild is released for a retry");

    failing.on = false;
    await loop.deleteGuild("guild_1");
    assert.deepEqual(db.purged, ["guild_1"]);
    assert.deepEqual(notes.deleted, [["acme", "research"]]);
    for (const agentId of ["a_1", "a_2"]) {
      assert.ok(!existsSync(path.join(tmp, "mach_1", agentId)));
    }
  });

  test("delete_guild_is_retryable_after_cleanup", async () => {
    const db = guildDb(["a_1"]);
    const notes = guildNotes();
    const loop = makeLoop(db, notes, tempDir("guilds-gen-"), new FakeSandboxes());
    await loop.deleteGuild("guild_1");
    await loop.deleteGuild("guild_1");
    assert.deepEqual(db.purged, ["guild_1", "guild_1"]);
  });

  test("delete_guild_missing_is_not_found", async () => {
    const loop = makeLoop(guildDb([]), guildNotes(), tempDir("guilds-gen-"), new FakeSandboxes());
    await assert.rejects(() => loop.deleteGuild("guild_missing"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /not found/);
      assert.equal(error.status, 404);
      return true;
    });
  });

  test("delete_guild_conflicts_while_member_generating", async () => {
    const loop = makeLoop(guildDb(["a_1", "a_2"]), guildNotes(), tempDir("guilds-gen-"), new FakeSandboxes());
    await loop.beginGeneration("r_1", "a_2");
    await assert.rejects(() => loop.deleteGuild("guild_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /already generating/);
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("delete_guild_conflicts_while_dispatching", async () => {
    const loop = makeLoop(guildDb(["a_1"]), guildNotes(), tempDir("guilds-gen-"), new FakeSandboxes());
    loop.groupChat._dispatch_tasks.set("guild_1", { promise: hangForever(), done: () => false });
    await assert.rejects(() => loop.deleteGuild("guild_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /delivering/);
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("a subscription agent's prepared prompt describes the tools its run offers by the names its harness calls them, and where it runs", async () => {
    const { loop, db } = await seededLoop();
    db.agent.config = agentConfig({ model: null, harness: "claude-code" });
    const keyed = await seededLoop();
    const subscription = await loop.preparation.prepare("a_1", null);
    const key = await keyed.loop.preparation.prepare("a_1", null);
    for (const text of ["remaining_tool_calls", "tool-invocation budget", "It is only for coordination"]) {
      assert.ok(key.system.includes(text), `a key agent reads ${text}`);
      assert.ok(subscription.system.includes(text), `a subscription agent reads ${text}`);
    }
    for (const tool of ["report_issue", "memory_write"]) {
      assert.ok(key.system.includes(`\`${tool}\``), `a key agent reads ${tool}`);
      assert.ok(subscription.system.includes(`\`mcp__guilds__${tool}\``), `a subscription agent reads ${tool} as Claude Code calls it`);
      assert.ok(!subscription.system.includes(`\`${tool}\``));
    }
    assert.ok(!subscription.system.includes("<tool>"));
    assert.ok(subscription.system.includes("A server you start listens on a port of `$GUILDS_PORTS`"));
    assert.ok(subscription.system.includes("from the platform's MCP server, `guilds`"));
    assert.ok(!key.system.includes("$GUILDS_PORTS"));
    assert.ok(subscription.system.includes("### Your Memory"));
  });

  test("add_message_rejects_group_runs", async () => {
    const { loop, db } = await seededLoop();
    db.run = {
      id: "r_group",
      agent_id: "a_1",
      status: "active",
      kind: "group",
      config_snapshot: {},
      errors: [],
      metadata: {},
      created_at: new Date(),
      updated_at: new Date(),
    };
    await assert.rejects(() => loop.addMessage("r_group", "hello"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /group-triggered/);
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("add_message_rejects_schedule_runs", async () => {
    const { loop, db } = await seededLoop();
    db.run = {
      id: "r_sched",
      agent_id: "a_1",
      status: "active",
      kind: "schedule",
      config_snapshot: {},
      errors: [],
      metadata: {},
      created_at: new Date(),
      updated_at: new Date(),
    };
    await assert.rejects(() => loop.addMessage("r_sched", "hello"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /schedule-triggered/);
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("deliver_schedule_run_inserts_wake_message", async () => {
    const { loop, db } = await seededLoop();
    const started: Array<[string, number]> = [];
    loop.generateInBackground = (runId, generation) => {
      started.push([runId, generation]);
    };
    await loop.runs.deliverScheduleRun(
      scheduleRow({ instruction: "Check the shared notes." }),
    );
    assert.deepEqual(started, [[String(db.create_args?.run_id), 1]]);
    assert.ok(loop.isAgentBusy("a_1"));
    assert.equal(db.run?.kind, "schedule");
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system", "schedule"],
    );
    const user = db.messages.filter((row) => (row.payload as Record<string, unknown>).role === "user");
    assert.equal(user.length, 1);
    assert.ok(String((user[0]?.payload as Record<string, unknown>).content).startsWith("Schedule wake-up: "));
    assert.ok(String((user[0]?.payload as Record<string, unknown>).content).includes("Check the shared notes."));
    assert.equal((user[0]?.metadata as Record<string, unknown>).source, "schedule");
    const names = (
      (db.run?.config_snapshot as { tools: Array<{ function: { name: string } }> }).tools ?? []
    ).map((item) => item.function.name);
    assert.ok(names.includes("group_post"));
    assert.ok(names.includes("report_issue"));
    assert.ok(names.includes("script_create"));
    assert.ok(!names.includes("schedule_create_cron"));
    assert.ok(!names.includes("schedule_create_window"));
  });

  test("schedule_delivery_reserves_agent_before_insert_and_releases_on_failure", async () => {
    const { loop, db } = await seededLoop();
    const busyDuringInsert: boolean[] = [];
    db.createScheduleRun = async () => {
      busyDuringInsert.push(loop.isAgentBusy("a_1"));
      throw new Error("insert failed");
    };
    await assert.rejects(
      () =>
        loop.runs.deliverScheduleRun(
          scheduleRow({ instruction: "Check the shared notes." }),
        ),
      /insert failed/,
    );
    assert.deepEqual(busyDuringInsert, [true]);
    assert.ok(!loop.isAgentBusy("a_1"));
    assert.equal(db.run, null);
  });

  test("schedule_delivery_is_busy_when_agent_taken_during_prompt_load", async () => {
    const { loop, db } = await seededLoop();
    const original = db.listGroupMessages.bind(db);
    db.listGroupMessages = async (...args) => {
      await loop.beginGeneration("r_other", "a_1");
      return original(...args);
    };
    await assert.rejects(
      () =>
        loop.runs.deliverScheduleRun(
          scheduleRow({ instruction: "Check the shared notes." }),
        ),
      (error: unknown) => error instanceof DeliveryBusyError,
    );
    assert.equal(db.run, null);
  });

  test("fire_due_skips_busy_agent_without_advancing", async () => {
    const { loop, db } = await seededLoop();
    db.due_schedules = [scheduleRow()];
    loop.generations.holdAgent("a_1");
    loop.runs.deliverScheduleRun = async () => {
      throw new Error("should not fire");
    };
    await loop.runs.fireDueSchedules(new Date());
    assert.deepEqual(db.fired, []);
  });

  test("fire_due_advances_after_start", async () => {
    const { loop, db } = await seededLoop();
    const now = new Date("2026-09-12T16:00:00Z");
    db.due_schedules = [scheduleRow()];
    const occurrences: Array<ScheduleOccurrence | undefined> = [];
    loop.runs.deliverScheduleRun = async (row, _runId, occurrence) => {
      db.delivered = row.id;
      occurrences.push(occurrence);
    };
    await loop.runs.fireDueSchedules(now);
    assert.equal(db.delivered, "sch_1");
    // The occurrence's run advances the schedule as it is created, so the tick does not.
    assert.deepEqual(db.fired, []);
    assert.equal(occurrences[0]?.scheduledFor.getTime(), new Date(scheduleRow().next_run_at).getTime());
    assert.equal(occurrences[0]?.firedAt.getTime(), now.getTime());
    assert.equal(occurrences[0]?.next.at.getTime(), nextRunAt(now, "*/30 * * * *").getTime());
  });

  test("delete_guild_blocks_new_runs_while_deleting", async () => {
    const db = guildDb(["a_1"]);
    db.getAgent = async () => agentRow({ guild_name: "research", org_slug: "acme" });
    const notes = guildNotes();
    const tmp = tempDir("guilds-gen-");
    const loop = makeLoop(db, notes, tmp, new FakeSandboxes());
    notes.deleteGuild = async () => {
      try {
        await loop.runs.createRun("a_1", null);
      } catch (error) {
        if (error instanceof RunRequestError) {
          notes.rejected = error;
        }
      }
    };
    await loop.deleteGuild("guild_1");
    assert.ok(notes.rejected);
    assert.equal(notes.rejected.status, 409);
    assert.match(notes.rejected.detail, /being deleted/);
  });

  test("note_write_enters_history", async () => {
    restoreBindings();
    const tmp = tempDir("guilds-gen-");
    const root = path.join(tmp, "notes");
    mkdirSync(root);
    const notes = new NotesStore(root, templatesRoot());
    await notes.createGuild("acme", "research");
    await notes.createAgent("acme", "research", "researcher");
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      tools: schemasFor(["note_write"]),
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    const calls = [
      {
        id: "call_1",
        type: "function" as const,
        function: {
          name: "note_write",
          arguments: '{"level":"agent","key":"slice5.md","content":"from-chat\\n"}',
        },
      },
    ];
    const artifacts = {
      async writeNote(actor: { orgId: string; agentId: string | null }, args: { key: string; content: string }) {
        const href = `org/${actor.orgId}/agents/${actor.agentId}/${args.key}`;
        return { href, row: noteRowAt(href, args.content) };
      },
      async guildsToAnnounce() {
        return [];
      },
    };
    const loop = makeLoop(db, notes, path.join(tmp, "workspaces"), new FakeSandboxes(), {
      artifacts: artifacts as never,
    });
    live.streamCompletion = fakeStream(db, calls);
    await loop.generator.generate("r_1", 1);
    const toolPayloads = db.messages
      .filter((row) => (row.payload as Record<string, unknown>).role === "tool")
      .map((row) => row.payload as Record<string, unknown>);
    assert.deepEqual(
      toolPayloads.map((item) => item.content),
      [withRemainingToolCalls("org/org_1/agents/a_1/slice5.md", 49)],
    );
    assert.equal(db.llm_histories[1]?.at(-1), toolPayloads[0]);
    assert.deepEqual(db.run.errors, []);
    restoreBindings();
  });

  test("create_run_without_message_stores_task_as_system_and_stays_idle", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const result = await loop.runs.createRun("a_1", null);
    assert.ok(db.create_args);
    const system = String(db.create_args.system_content);
    assert.ok(system.includes("You are an agent in a work guild"));
    assert.ok(system.includes("You are researcher. Your id is a_1."));
    const state = parsedState(system);
    assert.match(String(state.utc_now), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.match(
      String(state.utc_date),
      /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), \d{1,2} (January|February|March|April|May|June|July|August|September|October|November|December) \d{4}$/,
    );
    assert.equal(state.max_tool_calls, 50);
    assert.deepEqual((state.group as { members: unknown }).members, [{ name: "researcher" }]);
    assert.deepEqual((state.group as { history: unknown }).history, []);
    assert.deepEqual(state.collections, []);
    assert.ok(!("shared" in state));
    assert.ok(!("notes" in state));
    assert.ok(!("database" in state));
    assert.deepEqual(state.scripts, []);
    assert.deepEqual(state.environment, []);
    assert.ok(!("database" in state));
    assert.ok(String(db.create_args.task_content).includes("Assist the user and collaborate with the guild members."));
    assert.equal(db.create_args.user_content, null);
    const snapshot = db.run?.config_snapshot as Record<string, unknown>;
    assert.equal(snapshot.browser, false);
    assert.equal(snapshot.database, false);
    assert.equal(snapshot.max_tool_calls, 50);
    assert.equal(snapshot.max_input_tokens, 100000);
    assert.equal(snapshot.max_wake_ups, 10);
    assert.equal(snapshot.keep_tool_result_generations, 1);
    assert.equal(snapshot.projection_policy_version, 1);
    assert.deepEqual(snapshot.mcp, []);
    assert.ok(system.startsWith("<guidelines>"));
    assert.ok(system.includes("<task>"));
    assert.ok(system.includes("<state>"));
    assert.ok(system.includes("<memory>"));
    assert.ok(system.includes("There is no required format"));
    assert.deepEqual(
      db.messages.map((row) => (row.payload as Record<string, unknown>).role),
      ["system"],
    );
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system"],
    );
    assert.equal(result.generating, false);
    assert.ok(!loop.generations.isAgentBusy("a_1"));
  });

  test("a run snapshots the guild's tool-result turns for an agent that sets none, and the agent's own over the guild's", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    db.agent.guild_keep_tool_result_generations = 3;
    db.agent.config = { ...AGENT_CONFIG, keep_tool_result_generations: null };
    await loop.runs.createRun("a_1", null);
    assert.equal((db.run?.config_snapshot as Record<string, unknown>).keep_tool_result_generations, 3);
    db.agent.config = { ...AGENT_CONFIG, keep_tool_result_generations: 1 };
    await loop.runs.createRun("a_1", null);
    assert.equal((db.run?.config_snapshot as Record<string, unknown>).keep_tool_result_generations, 1);
  });

  test("create_run_offers_artifact_tools_not_database_tools", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    await loop.runs.createRun("a_1", null);
    assert.equal((db.run?.config_snapshot as Record<string, unknown>).database, false);
    const names = (
      (db.run?.config_snapshot as { tools: Array<{ function: { name: string } }> }).tools ?? []
    ).map((item) => item.function.name);
    assert.deepEqual(names, [
      "note_find",
      "note_get",
      "note_write",
      "note_delete",
      "record_search",
      "record_list",
      "record_add",
      "record_update",
      "record_remove",
      "file_find",
      "file_fetch",
      "file_put",
      "file_delete",
      "memory_write",
      "script_create",
      "script_list",
      "script_read",
      "script_run",
      "script_delete",
      "schedule_create_cron",
      "schedule_create_window",
      "schedule_list",
      "schedule_update",
      "schedule_pause",
      "schedule_resume",
      "schedule_delete",
      "secret_store",
      "secret_request",
      "group_post",
      "wake_after",
      "wake_cancel",
      "report_issue",
    ]);
    const state = parsedState(String(db.create_args?.system_content));
    assert.deepEqual(state.collections, []);
    assert.ok(!("database" in state));
  });

  test("create_run_omits_group_post_when_binding_is_off", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    db.bindings = [
      {
        id: "bind_off",
        catalog_kind: "native_tool",
        catalog_id: "group_post",
        scope: "agent",
        scope_id: "a_1",
        enabled: false,
        connection_id: null,
      },
    ];
    await loop.runs.createRun("a_1", null);
    const names = (
      (db.run?.config_snapshot as { tools: Array<{ function: { name: string } }> }).tools ?? []
    ).map((item) => item.function.name);
    assert.ok(!names.includes("group_post"));
    assert.ok(names.includes("report_issue"));
  });

  test("create_run_omits_script_tools_when_bindings_are_off", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    await loop.scripts.create(scriptOperator, "a_1", "keep", "why", "print(1)\n");
    db.bindings = SCRIPT_TOOLS.map((name) => ({
      id: `bind_off_${name}`,
      catalog_kind: "native_tool",
      catalog_id: name,
      scope: "agent",
      scope_id: "a_1",
      enabled: false,
      connection_id: null,
    }));
    await loop.runs.createRun("a_1", null);
    const names = (
      (db.run?.config_snapshot as { tools: Array<{ function: { name: string } }> }).tools ?? []
    ).map((item) => item.function.name);
    for (const name of SCRIPT_TOOLS) {
      assert.ok(!names.includes(name));
    }
    assert.ok(names.includes("report_issue"));
    assert.deepEqual((db.run?.config_snapshot as { scripts?: unknown[] }).scripts, []);
    const state = parsedState(String(db.create_args?.system_content));
    assert.deepEqual(state.scripts, []);
    const system = String(db.create_args?.system_content);
    assert.ok(!system.includes("script_create"));
    assert.ok(!system.includes("<capability"));
  });

  test("create_run_omits_note_guides_when_bindings_are_off", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    db.bindings = NOTE_TOOLS.map((name) => ({
      id: `bind_off_${name}`,
      catalog_kind: "native_tool",
      catalog_id: name,
      scope: "agent",
      scope_id: "a_1",
      enabled: false,
      connection_id: null,
    }));
    await loop.runs.createRun("a_1", null);
    const names = (
      (db.run?.config_snapshot as { tools: Array<{ function: { name: string } }> }).tools ?? []
    ).map((item) => item.function.name);
    for (const name of NOTE_TOOLS) {
      assert.ok(!names.includes(name));
    }
    const system = String(db.create_args?.system_content);
    assert.ok(!system.includes("note_find"));
    assert.ok(!system.includes("note_write"));
    assert.ok(!system.includes("<capability"));
    assert.ok(system.includes("collections you can read"));
  });

  test("generate_refuses_script_create_when_it_was_not_offered", async () => {
    restoreBindings();
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      tools: [{ type: "function" as const, function: { name: "note_find", description: "", parameters: { type: "object" } } }],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    live.streamCompletion = fakeStream(db, [
      {
        id: "call_1",
        type: "function" as const,
        function: {
          name: "script_create",
          arguments: '{"name":"scratch","description":"why","source":"print(1)"}',
        },
      },
    ]);
    await loop.generator.generate("r_1", 1);
    const tool = db.messages
      .filter((row) => (row.payload as Record<string, unknown>).role === "tool")
      .map((row) => row.payload as Record<string, unknown>);
    assert.match(String(tool[0]?.content), /not offered this run/);
    assert.equal((await loop.scripts.listForAgent("a_1")).length, 0);
    restoreBindings();
  });

  test("generate_drops_browser_when_it_is_now_off", async () => {
    restoreBindings();
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      browser: true,
      tools: [
        { type: "function" as const, function: { name: "browser_navigate", description: "", parameters: { type: "object" } } },
        { type: "function" as const, function: { name: "note_find", description: "", parameters: { type: "object" } } },
      ],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    db.agent.config = { ...AGENT_CONFIG, browser: false };
    db.bindings = platformBindings();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    live.streamCompletion = fakeStream(db, [
      { id: "call_1", type: "function" as const, function: { name: "browser_navigate", arguments: '{"url":"https://example.com"}' } },
    ]);
    await loop.generator.generate("r_1", 1);
    const tools = db.messages
      .filter((row) => (row.payload as Record<string, unknown>).role === "tool")
      .map((row) => row.payload as Record<string, unknown>);
    assert.equal(tools.length, 1);
    assert.match(String(tools[0]?.content), /not offered this run/);
    restoreBindings();
  });

  test("create_run_with_message_appends_user_and_starts_generation", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const result = await loop.runs.createRun("a_1", "hello");
    assert.equal(db.create_args?.user_content, "hello");
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system", "ui"],
    );
    assert.deepEqual(db.messages[1]?.payload, { role: "user", content: "hello" });
    assert.deepEqual(db.messages[1]?.metadata, { generation: 1, source: "ui" });
    assert.equal(result.generating, true);
    assert.ok(loop.generations.isAgentBusy("a_1"));
  });

  test("create_run_stores_attachment_refs_on_the_user_row", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const attachments = [
      { id: "att_1", filename: "shot.png", mime: "image/png", kind: "image" as const },
    ];
    await loop.runs.createRun("a_1", "", attachments);
    assert.equal(db.create_args?.user_content, "");
    assert.deepEqual(db.messages[1]?.payload, { role: "user", content: "" });
    assert.deepEqual(db.messages[1]?.metadata, {
      generation: 1,
      source: "ui",
      attachments,
    });
  });

  test("add_message_stores_attachment_refs", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const created = await loop.runs.createRun("a_1", null);
    const attachments = [
      { id: "att_2", filename: "note.jpg", mime: "image/jpeg", kind: "image" as const },
    ];
    await loop.addMessage(String(created.id), "look", attachments);
    const user = db.messages.find((row) => (row.payload as { role?: string }).role === "user");
    assert.deepEqual(user?.payload, { role: "user", content: "look" });
    assert.deepEqual(user?.metadata, { generation: 1, source: "ui", attachments });
  });

  test("create_run_group_context_keeps_last_ten", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    db.group_messages = Array.from({ length: 12 }, (_, index) => ({
      id: index + 1,
      guild_id: "guild_1",
      seq: index + 1,
      author_type: "user",
      author_name: "user",
      author_agent_id: null,
      content: `m${index + 1}`,
      tagged_names: [],
      tagged_agent_ids: [],
    }));
    await loop.runs.createRun("a_1", "hello");
    const state = parsedState(String(db.create_args?.system_content));
    const history = (state.group as { history: Array<{ content: string }> }).history;
    assert.deepEqual(
      history.map((item) => item.content),
      Array.from({ length: 10 }, (_, index) => `m${index + 3}`),
    );
    assert.equal(history.length, CONTEXT_HISTORY_LIMIT);
  });

  test("create_run_group_context_uses_typesafe_history_and_falls_back", async () => {
    const { db, notes, tmp } = await seededLoop();
    db.group_messages = Array.from({ length: 15 }, (_, index) => ({
      id: index + 1,
      guild_id: "guild_1",
      seq: index + 1,
      author_type: "user",
      author_name: "user",
      author_agent_id: null,
      content: `m${index + 1}`,
      tagged_names: [],
      tagged_agent_ids: [],
    }));
    const keepLatestAndOne = createGroupRouter({
      client: createTypeSafeClient({
        evaluate: async ({ questions }) => ({
          model: "jev-latest",
          answers: Object.fromEntries(
            Object.keys(questions).map((id) => [
              id,
              { type: "noul" as const, noul: id === "keep_5" ? 0.9 : 0.1 },
            ]),
          ),
        }),
      }),
    });
    const loop = makeLoop(db, notes, path.join(tmp, "workspaces"), new FakeSandboxes(), {
      groupRouter: keepLatestAndOne,
    });
    loop.generateInBackground = () => undefined;
    await loop.runs.createRun("a_1", "hello");
    const state = parsedState(String(db.create_args?.system_content));
    const history = (state.group as { history: Array<{ content: string }> }).history;
    assert.deepEqual(
      history.map((item) => item.content),
      ["m5", "m7", "m8", "m9", "m10", "m11", "m12", "m13", "m14", "m15"],
    );
  });

  test("create_run_without_message_is_allowed_while_agent_is_busy", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    await loop.beginGeneration("r_other", "a_1");
    const result = await loop.runs.createRun("a_1", null);
    assert.equal(db.create_args?.user_content, null);
    assert.equal(result.generating, false);
    assert.ok(!loop.generations.isGenerating(String(result.id)));
  });

  test("list_run_payloads_only_marks_active_run_as_generating", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    await loop.runs.createRun("a_1", null);
    const pastRun = { ...db.run, id: "r_past" };
    const activeRun = { ...db.run, id: "r_active" };
    db.listRuns = async () => [activeRun as Record<string, unknown>, pastRun as Record<string, unknown>];
    await loop.beginGeneration("r_active", "a_1");
    const payloads = await loop.listRunViews("a_1");
    const byId = Object.fromEntries(payloads.map((item) => [String(item.id), item]));
    assert.equal(byId.r_active?.generating, true);
    assert.equal(byId.r_past?.generating, false);
  });

  test("create_run_with_message_conflicts_while_agent_is_busy", async () => {
    const { loop } = await seededLoop();
    await loop.beginGeneration("r_other", "a_1");
    await assert.rejects(() => loop.runs.createRun("a_1", "hello"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /already generating/);
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("first_user_message_on_idle_run_is_generation_one", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const created = await loop.runs.createRun("a_1", null);
    await loop.addMessage(String(created.id), "hello");
    const user = db.messages[db.messages.length - 1];
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system", "ui"],
    );
    assert.deepEqual(user?.payload, { role: "user", content: "hello" });
    assert.deepEqual(user?.metadata, { generation: 1, source: "ui" });
    assert.equal(user?.seq, 1);
  });

  test("later_turn_does_not_reinject_state", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const created = await loop.runs.createRun("a_1", "hello");
    loop.endGeneration(String(created.id));
    await loop.addMessage(String(created.id), "again");
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system", "ui", "ui"],
    );
    assert.deepEqual(db.messages[db.messages.length - 1]?.payload, { role: "user", content: "again" });
    assert.deepEqual(db.messages[db.messages.length - 1]?.metadata, { generation: 2, source: "ui" });
  });

  test("later_turn_keeps_opening_state_when_notes_change", async () => {
    const { loop, db, notes } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const created = await loop.runs.createRun("a_1", "hello");
    const opening = parsedState(String(db.create_args?.system_content));
    loop.endGeneration(String(created.id));
    await notes.writePrivateNote("acme", "research", "researcher", "hello.md", "note");
    await loop.addMessage(String(created.id), "again");
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system", "ui", "ui"],
    );
    assert.ok(!("notes" in opening));
    assert.deepEqual(opening.collections, []);
    assert.deepEqual(db.messages[db.messages.length - 1]?.payload, { role: "user", content: "again" });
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

  test("generate_starts_browser_sandbox", async () => {
    restoreBindings();
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      browser: true,
      tools: [],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    live.streamCompletion = async function* stream() {
      yield ["done", completionReply("done")];
    };
    await loop.generator.generate("r_1", 1);
    assert.deepEqual(sandboxes.browser_starts, [], "Chrome starts on the first browser call, not with the run");
    assert.ok(existsSync(path.join(loop.machines.workspaceRoot, "mach_1", "a_1", ".browser")));
    restoreBindings();
  });

  test("ensure_browser_requires_flag", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: false };
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    await assert.rejects(() => loop.machines.ensureBrowser("a_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /browser is not enabled/);
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("ensure_browser_fills_sparse_recipe_config", async () => {
    const db = new FakeDB({});
    db.agent.config = { model: AGENT_CONFIG.model, browser: true };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, {
      idleTimeoutMs: 15 * 60 * 1000,
    });
    const sandbox = await loop.machines.ensureBrowser("a_1");
    assert.ok(sandbox);
    assert.deepEqual(sandboxes.browser_starts, ["a_1"]);
    loop.machines.cancelIdle("mach_1");
    loop.machines.cancelBrowserIdle("a_1");
  });

  test("ensure_browser_wakes_the_machine_and_starts_the_agents_chrome", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: true };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, {
      idleTimeoutMs: 15 * 60 * 1000,
    });
    const sandbox = await loop.machines.ensureBrowser("a_1");
    assert.ok(sandbox);
    assert.deepEqual(sandboxes.created.map((machine) => machine.id), ["mach_1"]);
    assert.deepEqual(sandboxes.browser_starts, ["a_1"]);
    assert.ok(loop.machines.idle.has("mach_1"));
    assert.ok(loop.machines.browserIdle.has("a_1"));
    loop.machines.cancelIdle("mach_1");
    loop.machines.cancelBrowserIdle("a_1");
  });

  test("ensure_browser_during_generation_keeps_running_machine", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: true };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    sandboxes.running.add("mach_1");
    await loop.beginGeneration("r_1", "a_1");
    const sandbox = await loop.machines.ensureBrowser("a_1");
    assert.ok(sandbox);
    assert.deepEqual(sandboxes.created, []);
    assert.deepEqual(sandboxes.browser_starts, ["a_1"]);
    assert.ok(!loop.machines.idle.has("mach_1"));
    loop.machines.cancelBrowserIdle("a_1");
  });

  test("the_agents_chrome_stops_after_its_idle_timeout_and_the_machine_stays", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: true };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 30 });
    sandboxes.running.add("mach_1");
    await loop.machines.ensureBrowser("a_1");
    loop.machines.cancelIdle("mach_1");
    await sleep(90);
    assert.deepEqual(sandboxes.stopped, [{ agentId: "a_1", what: "browser" }]);
    assert.deepEqual(sandboxes.destroyed, []);
  });

  test("an_instances_chrome_stays_up_while_it_generates_its_idle_stop_armed_again", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: true };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 30 });
    sandboxes.running.add("mach_1");
    await loop.beginGeneration("r_1", "a_1");
    await loop.machines.ensureBrowser("a_1");
    await sleep(90);
    assert.deepEqual(sandboxes.stopped, [], "a generation may be using its Chrome");
    assert.ok(loop.machines.browserIdle.has("a_1"), "the idle stop is armed again");
    loop.endGeneration("r_1");
    loop.machines.cancelIdle("mach_1");
    await sleep(90);
    assert.deepEqual(sandboxes.stopped, [{ agentId: "a_1", what: "browser" }]);
    loop.machines.cancelTimers();
  });

  test("each_instance_has_its_own_chrome_idle_stop", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: true };
    const primary = agentRow({ config: { ...AGENT_CONFIG, browser: true } });
    const second = { ...primary, instance_id: asInstanceId("ai_seat_2"), instance_ordinal: 2 };
    const getAgent = db.getAgent.bind(db);
    db.getAgent = async (agentId: string, instanceId?: string) =>
      instanceId === second.instance_id ? second : getAgent(agentId);
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 60 });
    const sandbox = { id: "sbx_fake", commands: sandboxes.commands } as never;
    await loop.machines.ensureRunBrowser(primary, sandbox);
    await loop.machines.ensureRunBrowser(second, sandbox);
    assert.deepEqual(sandboxes.browser_instance_starts, ["a_1", "ai_seat_2"]);
    // Browser calls on the second instance keep its Chrome up; the primary's times out alone.
    for (let tick = 0; tick < 10; tick += 1) {
      await sleep(15);
      loop.machines.touchSandbox("a_1", second.instance_id);
    }
    assert.deepEqual(sandboxes.browser_instance_stops, ["a_1"]);
    assert.ok(loop.machines.browserIdle.has("ai_seat_2"));
    await sleep(150);
    assert.deepEqual(sandboxes.browser_instance_stops, ["a_1", "ai_seat_2"]);
    // A browser settings change stops every instance's Chrome that runs.
    await loop.machines.ensureRunBrowser(second, sandbox);
    await loop.machines.agentBrowserChanged("a_1");
    assert.deepEqual(sandboxes.browser_instance_stops.slice(2), ["a_1", "ai_seat_2"]);
    assert.deepEqual(loop.machines.browserIdle.keys(), []);
    loop.machines.cancelIdle("mach_1");
  });

  test("a_browser_language_change_restarts_only_that_agents_chrome", async () => {
    const db = new FakeDB({});
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    await loop.machines.agentBrowserChanged("a_1");
    assert.deepEqual(sandboxes.stopped, [{ agentId: "a_1", what: "browser" }]);
    assert.deepEqual(sandboxes.destroyed, []);
  });

  test("create_run_omits_script_tools_when_scripting_is_off", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    db.agent.config = { ...AGENT_CONFIG, scripting: false };
    await loop.scripts.create(scriptOperator, "a_1", "keep", "why", "print(1)\n");
    await loop.runs.createRun("a_1", null);
    const names = (
      (db.run?.config_snapshot as { tools: Array<{ function: { name: string } }> }).tools ?? []
    ).map((item) => item.function.name);
    for (const name of SCRIPT_TOOLS) {
      assert.ok(!names.includes(name));
    }
    assert.deepEqual((db.run?.config_snapshot as { scripts?: unknown[] }).scripts, []);
  });

  test("create_run_offers_parameterised_script_as_a_tool", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const schema = {
      type: "object",
      properties: { symbol: { type: "string" } },
      required: ["symbol"],
    };
    await loop.scripts.create(
      scriptOperator,
      "a_1",
      "priced",
      "price a bag",
      "import json,sys; print(json.load(sys.stdin)['symbol'])\n",
      schema,
    );
    await loop.runs.createRun("a_1", null);
    const tools = (db.run?.config_snapshot as { tools: Array<Record<string, unknown>> }).tools ?? [];
    const priced = tools.find((tool) => {
      const fn = tool.function as { name?: string } | undefined;
      return fn?.name === "priced";
    }) as { function: { name: string; description: string; parameters: Record<string, unknown> } } | undefined;
    assert.ok(priced);
    assert.equal(priced.function.description, "price a bag");
    assert.deepEqual(priced.function.parameters, {
      type: "object",
      properties: { symbol: { type: "string" } },
      required: ["symbol"],
    });
  });

  test("generation offers a snapshotted first-class script even when tools omitted it", async () => {
    restoreBindings();
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      tools: [{ type: "function" as const, function: { name: "script_run", description: "", parameters: { type: "object" } } }],
      scripts: [
        {
          id: "script_1",
          name: "priced",
          description: "price a bag",
          parameters: {
            type: "object",
            properties: { symbol: { type: "string" } },
            required: ["symbol"],
          },
          source: "print(1)\n",
          source_hash: "abc",
        },
      ],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    const sandboxes = new FakeSandboxes();
    const commands = sandboxes.commands as FakeCommands & {
      envs: Array<Record<string, string> | undefined>;
    };
    commands.envs = [];
    const originalRun = commands.run.bind(commands);
    commands.run = async (command, opts) => {
      commands.envs.push((opts as { envs?: Record<string, string> } | undefined)?.envs);
      return originalRun(command, opts);
    };
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    const offered: unknown[] = [];
    live.streamCompletion = async function* stream(options: { messages: Array<Record<string, unknown>>; tools?: unknown[] | null }) {
      db.llm_histories.push([...options.messages]);
      if (options.tools) {
        offered.push(...options.tools);
      }
      const payload =
        db.llm_histories.length === 1
          ? {
              role: "assistant" as const,
              content: "",
              tool_calls: [
                { id: "call_1", type: "function" as const, function: { name: "priced", arguments: '{"symbol":"ETH"}' } },
              ],
            }
          : { role: "assistant" as const, content: "done" };
      yield [
        "done" as const,
        {
          payload,
          metadata: {
            usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 },
            latency_ms: 1,
            finish_reason: "tool_calls" in payload ? "tool_calls" : "stop",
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
    const names = offered.map((tool) => {
      const record = tool as { function?: { name?: string } };
      return record.function?.name;
    });
    assert.ok(names.includes("priced"));
    assert.ok(names.includes("script_run"));
    assert.deepEqual(withoutWorkspaceMeasure(commands.commands), [launcherCommand(HOME, "priced")]);
    assert.equal(workspaceMeasureCount(commands.commands), 1, "the helper's answer is no size, so the machine is not measured");
    assert.deepEqual(commands.envs[0]?.[SCRIPT_ARGS_ENV], JSON.stringify({ symbol: "ETH" }));
    restoreBindings();
  });

  test("create_run_omits_memory_write_when_binding_is_off", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    db.bindings = [
      {
        id: "bind_off_memory_write",
        catalog_kind: "native_tool",
        catalog_id: "memory_write",
        scope: "agent",
        scope_id: "a_1",
        enabled: false,
        connection_id: null,
      },
    ];
    await loop.runs.createRun("a_1", null);
    const names = (
      (db.run?.config_snapshot as { tools: Array<{ function: { name: string } }> }).tools ?? []
    ).map((item) => item.function.name);
    assert.ok(!names.includes("memory_write"));
    const system = String(db.create_args?.system_content);
    assert.ok(!system.includes("memory_write"));
    assert.ok(system.includes("<memory>"));
    assert.ok(!system.includes("<capability"));
  });

  test("create_run_omits_memory_when_memory_is_off", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    db.agent.config = { ...AGENT_CONFIG, memory: false };
    await loop.runs.createRun("a_1", null);
    const names = (
      (db.run?.config_snapshot as { tools: Array<{ function: { name: string } }> }).tools ?? []
    ).map((item) => item.function.name);
    assert.ok(!names.includes("memory_write"));
    assert.equal((db.run?.config_snapshot as { memory?: boolean }).memory, false);
    const system = String(db.create_args?.system_content ?? "");
    assert.ok(!system.includes("<memory>"));
    assert.ok(!system.includes("memory_write"));
  });

  test("ensure_cli_wakes_plain_sandbox_and_starts_terminal", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: false };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, {
      idleTimeoutMs: 5 * 60 * 1000,
    });
    const sandbox = await loop.machines.ensureCli("a_1");
    assert.ok(sandbox);
    assert.deepEqual(sandboxes.created.map((machine) => machine.id), ["mach_1"]);
    assert.deepEqual(sandboxes.browser_starts, []);
    assert.equal(sandboxes.cli_starts, 1);
    assert.ok(loop.machines.idle.has("mach_1"));
    loop.machines.cancelIdle("mach_1");
  });

  test("ensure_cli_runs_on_the_machine_of_its_tier", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: true };
    Object.assign(db.agent, { machine_box: "custom", machine_cpu: "1.5", machine_memory_mib: 3072 });
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, {
      idleTimeoutMs: 5 * 60 * 1000,
    });
    await loop.machines.ensureCli("a_1");
    assert.deepEqual(sandboxes.created, [{ id: "mach_1", orgId: "org_1", box: "custom", cpu: 1.5, memoryMib: 3072 }]);
    loop.machines.cancelIdle("mach_1");
  });

  test("ensure_cli_waits_for_an_exclusive_lifecycle_operation_on_the_agent", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: false };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 5 * 60 * 1000 });
    const unlock = await loop.generations.lockLifecycle("a_1", "exclusive");
    const starting = loop.machines.ensureCli("a_1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sandboxes.cli_starts, 0, "the terminal never starts in a home a lifecycle operation replaces");
    unlock();
    await starting;
    assert.equal(sandboxes.cli_starts, 1);
    loop.machines.cancelIdle("mach_1");
  });

  test("ensure_cli_during_generation_uses_running_machine", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: false };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    sandboxes.running.add("mach_1");
    await loop.beginGeneration("r_1", "a_1");
    const sandbox = await loop.machines.ensureCli("a_1");
    assert.ok(sandbox);
    assert.deepEqual(sandboxes.created, []);
    assert.equal(sandboxes.cli_starts, 1);
    assert.ok(!loop.machines.idle.has("mach_1"));
  });

  test("ensure_cli_reports_terminal_start_failure", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: false };
    const sandboxes = new FakeSandboxes();
    sandboxes.cli_failure = "terminal failed to start";
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, {
      idleTimeoutMs: 5 * 60 * 1000,
    });
    await assert.rejects(() => loop.machines.ensureCli("a_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.equal(error.status, 503);
      assert.match(error.detail, /terminal failed to start/);
      return true;
    });
    loop.machines.cancelIdle("mach_1");
  });

  /** The four Browser and CLI view calls, each for one named instance. */
  const VIEW_CALLS: Array<[string, (loop: ReturnType<typeof makeLoop>, instanceId: string) => Promise<unknown>]> = [
    ["ensureCli", (loop, instanceId) => loop.machines.ensureCli("a_1", instanceId)],
    ["ensureBrowser", (loop, instanceId) => loop.machines.ensureBrowser("a_1", instanceId)],
    ["cliProxyTarget", (loop, instanceId) => loop.machines.cliProxyTarget("a_1", instanceId)],
    ["browserProxyTarget", (loop, instanceId) => loop.machines.browserProxyTarget("a_1", instanceId)],
  ];

  /** A loop whose agent is instance #2 on a running machine, with the lifecycle lock held exclusive. */
  async function queuedView(): Promise<{ db: FakeDB; sandboxes: FakeSandboxes; loop: ReturnType<typeof makeLoop>; unlock: () => void }> {
    const db = new FakeDB({});
    Object.assign(db.agent, { config: { ...AGENT_CONFIG, browser: true }, instance_id: asInstanceId("ins_2"), instance_ordinal: 2, machine_slot: 1 });
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 5 * 60 * 1000 });
    const unlock = await loop.generations.lockLifecycle("a_1", "exclusive");
    return { db, sandboxes, loop, unlock };
  }

  for (const [name, call] of VIEW_CALLS) {
    test(`${name}_queued_behind_a_removal_never_reaches_the_removed_instance`, async () => {
      const { db, sandboxes, loop, unlock } = await queuedView();
      const view = call(loop, "ins_2");
      await sleep(20);
      // The removal finishes while the view waits: #2 is gone, the agent reads as its primary. A new
      // row, so a read taken before the lock keeps the old one.
      db.agent = { ...db.agent, instance_id: asInstanceId("a_1"), instance_ordinal: 1, machine_slot: 0 };
      unlock();
      await assert.rejects(view, (error: unknown) => error instanceof RunRequestError && error.status === 404);
      assert.deepEqual(sandboxes.views, [], "no start and no target for the removed instance");
      loop.machines.cancelIdle("mach_1");
    });

    test(`${name}_queued_behind_a_move_uses_the_new_machine_and_slot`, async () => {
      const { db, sandboxes, loop, unlock } = await queuedView();
      const view = call(loop, "ins_2");
      await sleep(20);
      // The move finishes while the view waits: #2 now sits in slot 3 of mach_2, already running.
      db.agent = { ...db.agent, machine_id: "mach_2", machine_slot: 3 };
      sandboxes.running.add("mach_2");
      unlock();
      await view;
      assert.ok(sandboxes.views.length > 0);
      for (const seen of sandboxes.views) {
        assert.deepEqual([seen.machineId, seen.slot, seen.instanceId], ["mach_2", 3, "ins_2"], `${seen.what} used a stale seat`);
      }
      assert.ok(sandboxes.created.every((machine) => machine.id === "mach_2"), "no container for the old machine");
      loop.machines.cancelIdle("mach_1");
      loop.machines.cancelIdle("mach_2");
    });
  }

  test("cli_proxy_target_needs_a_running_sandbox_and_carries_the_secret_path", async () => {
    const db = new FakeDB({});
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    await assert.rejects(() => loop.machines.cliProxyTarget("a_1"), (error: unknown) => {
      assert.ok(error instanceof SandboxStoppedError);
      assert.equal(error.status, 503);
      assert.match(error.detail, /sandbox is not running/);
      return true;
    });
    assert.equal(sandboxes.running.size, 0, "a proxied view does not wake the machine");
    assert.equal(sandboxes.cli_starts, 0);
    sandboxes.running.add("mach_1");
    const [base, headers] = await loop.machines.cliProxyTarget("a_1");
    assert.equal(base, `http://cli.test/t/${sandboxes.cli_token}`);
    assert.deepEqual(headers, { "OPEN-SANDBOX-API-KEY": "k" });
    assert.equal(sandboxes.cli_starts, 1);
  });

  test("touch_sandbox_restarts_only_an_armed_idle_timer", async () => {
    const db = new FakeDB({});
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 60_000 });
    loop.machines.touchSandbox("a_1");
    await sleep(5);
    assert.ok(!loop.machines.idle.has("mach_1"));
    loop.machines.armIdle("mach_1");
    loop.machines.armBrowserIdle("a_1");
    const armed = loop.machines.idle.get("mach_1");
    const chrome = loop.machines.browserIdle.get("a_1");
    loop.machines.touchSandbox("a_1");
    await sleep(5);
    const restarted = loop.machines.idle.get("mach_1");
    assert.ok(restarted);
    assert.notEqual(restarted, armed);
    assert.notEqual(loop.machines.browserIdle.get("a_1"), chrome, "pane input keeps the agent's Chrome up");
    await loop.beginGeneration("r_1", "a_1");
    loop.machines.armIdle("mach_1");
    const duringRun = loop.machines.idle.get("mach_1");
    loop.machines.touchSandbox("a_1");
    await sleep(5);
    assert.equal(loop.machines.idle.get("mach_1"), duringRun);
    loop.machines.cancelIdle("mach_1");
    loop.machines.cancelBrowserIdle("a_1");
  });

  test("generation_injects_secret_granted_after_run_start", async () => {
    restoreBindings();
    process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      tools: [],
      secrets: [],
    };
    const db = new FakeDB({ ...snapshot, tools: [{ type: "function" as const, function: { name: "script_run", description: "", parameters: { type: "object" } } }] });
    db.agent.org_id = "org_1";
    db.secrets = [liveSecret()];
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    await loop.scripts.create(scriptOperator, "a_1", "sign", "signs", "print(1)");
    live.streamCompletion = fakeStream(db, [
      { id: "call_1", type: "function" as const, function: { name: "script_run", arguments: '{"name":"sign"}' } },
    ]);
    await loop.generator.generate("r_1", 1);
    const commands = sandboxes.commands as FakeCommands;
    const run = commands.commands.indexOf(launcherCommand(HOME, "sign"));
    const envs = commands.options[run]?.envs as Record<string, string>;
    assert.equal(envs.WALLET_PRIVATE_KEY, "wallet-secret", "the secret reaches the command, not the container");
    assert.equal(envs.HOME, HOME);
    assert.equal(commands.options[run]?.workingDirectory, HOME);
    const measure = commands.commands.findIndex((command) => command.includes("guilds-code"));
    assert.equal((commands.options[measure]?.envs as Record<string, string>).WALLET_PRIVATE_KEY, undefined);
    assert.deepEqual((db.run.config_snapshot as Record<string, unknown>).secrets, [
      { id: "sec_1", name: "WALLET_PRIVATE_KEY", description: "signs sends" },
    ]);
    restoreBindings();
  });

  test("secret_access_changed_syncs_snapshot_and_replaces_no_container", async () => {
    process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
    const db = new FakeDB({ secrets: [] });
    db.agent.org_id = "org_1";
    db.secrets = [liveSecret()];
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    await loop.secrets.secretAccessChanged(["a_1"]);
    assert.deepEqual((db.run.config_snapshot as Record<string, unknown>).secrets, [
      { id: "sec_1", name: "WALLET_PRIVATE_KEY", description: "signs sends" },
    ]);
    assert.deepEqual(sandboxes.destroyed, []);
  });

  test("later_turn_lists_secret_granted_after_run_start", async () => {
    process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const created = await loop.runs.createRun("a_1", "hello");
    loop.endGeneration(String(created.id));
    db.secrets = [liveSecret()];
    await loop.addMessage(String(created.id), "again");
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system", "ui", "ui"],
    );
    assert.deepEqual((db.run?.config_snapshot as Record<string, unknown>).secrets, [
      { id: "sec_1", name: "WALLET_PRIVATE_KEY", description: "signs sends" },
    ]);
  });

  test("later_turn_keeps_opening_memory", async () => {
    const { loop, db, notes } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const created = await loop.runs.createRun("a_1", "hello");
    loop.endGeneration(String(created.id));
    await notes.writeMemory("acme", "research", "researcher", "inbox", {
      source: "r_test",
      replacedBy: "run r_test (direct)",
    });
    await loop.addMessage(String(created.id), "again");
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system", "ui", "ui"],
    );
    assert.deepEqual(db.messages[db.messages.length - 1]?.payload, { role: "user", content: "again" });
    assert.deepEqual(db.messages[db.messages.length - 1]?.metadata, { generation: 2, source: "ui" });
  });

  test("schedule_wake_finishes_without_memory_write", async () => {
    restoreBindings();
    const { loop, db } = await seededLoop();
    let calls = 0;
    live.streamCompletion = async function* replies() {
      calls += 1;
      yield ["done", completionReply("checked")];
    };
    await loop.runs.deliverScheduleRun(scheduleRow({ instruction: "check inbox" }));
    await waitTask(loop, String(db.run?.id));
    assert.equal(calls, 1);
    assert.ok(!db.messages.some((row) => (row.metadata as Record<string, unknown>).source === "memory"));
    restoreBindings();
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

  test("schedule_wake_hides_memory_write_when_binding_off", async () => {
    restoreBindings();
    const { loop, db } = await seededLoop();
    db.bindings = [
      {
        id: "bind_off",
        catalog_kind: "native_tool",
        catalog_id: "memory_write",
        scope: "agent",
        scope_id: "a_1",
        enabled: false,
        connection_id: null,
      },
    ];
    let calls = 0;
    live.streamCompletion = async function* replies() {
      calls += 1;
      yield ["done", completionReply("checked")];
    };
    await loop.runs.deliverScheduleRun(scheduleRow({ instruction: "check inbox" }));
    await waitTask(loop, String(db.run?.id));
    const names = (
      (db.run?.config_snapshot as { tools: Array<{ function: { name: string } }> }).tools ?? []
    ).map((item) => item.function.name);
    assert.ok(!names.includes("memory_write"));
    assert.equal(calls, 1);
    const system = String(db.create_args?.system_content ?? "");
    assert.ok(!system.includes("memory_write"));
    assert.ok(system.includes("<memory>"));
    restoreBindings();
  });

  test("org concurrent cap rejects a second busy agent", async () => {
    const db = new FakeDB({});
    const agents: Record<string, Record<string, unknown>> = {
      a_1: { ...db.agent, id: "a_1", org_id: "org_1" },
      a_2: { ...db.agent, id: "a_2", instance_id: "a_2", org_id: "org_1" },
    };
    db.getAgent = async (agentId: string) => agents[agentId] ?? null;
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), {}, {
      policy: limitedPolicy({ maxConcurrentRuns: 1 }),
    });
    await loop.beginGeneration("r_1", "a_1");
    await assert.rejects(() => loop.beginGeneration("r_2", "a_2"), (error: unknown) => {
      assert.ok(error instanceof ConflictError);
      assert.match(error.message, /plan limit reached: concurrent generations/);
      return true;
    });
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

  test("hydrate_runs_with_the_inlined_task_and_the_memory_the_store_gives_the_agent", async () => {
    const { notes, tmp } = await seededLoop();
    const asked: string[] = [];
    const artifacts = {
      async agentTask(agent: { id: string }) {
        asked.push(agent.id);
        return { expanded: { ok: true, text: "Follow the inlined rules." }, memoryText: "- remembered" };
      },
    };
    const loop = makeLoop(new FakeDB({}), notes, path.join(tmp, "workspaces"), new FakeSandboxes(), {
      artifacts: artifacts as never,
    });
    const [, task, memory] = await loop.preparation.prompts(agentRow({ task: "Follow ![[org/org_1/rules.md]]" }));
    assert.equal(task, "Follow the inlined rules.");
    assert.equal(memory, "- remembered");
    assert.deepEqual(asked, ["a_1"]);
  });

  test("hydrate_refuses_a_run_whose_task_embeds_the_store_refuses", async () => {
    const { notes, tmp } = await seededLoop();
    const artifacts = {
      async agentTask() {
        return { expanded: { ok: false, error: "embed budget exceeded" }, memoryText: "" };
      },
    };
    const loop = makeLoop(new FakeDB({}), notes, path.join(tmp, "workspaces"), new FakeSandboxes(), {
      artifacts: artifacts as never,
    });
    await assert.rejects(loop.preparation.prompts(agentRow({})), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.equal(error.status, 422);
      assert.equal(error.message, "embed budget exceeded");
      return true;
    });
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
