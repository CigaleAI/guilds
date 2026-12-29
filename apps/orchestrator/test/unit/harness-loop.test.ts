import assert from "node:assert/strict";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";
import { generationLive } from "../../src/generation/completion.js";
import { harnessTurnFailure, isCliKilled } from "../../src/generation/harness-ending.js";
import { harnessTurnTiming, type SubscriptionGeneration } from "../../src/generation/harness-loop.js";
import { attachmentHomePath, harnessTurnPrompt, runAttachments } from "../../src/generation/harness-prompt.js";
import { configSnapshot } from "../../src/generation/snapshot.js";
import { INTERRUPTED_CONTENT } from "../../src/generation/tool-calls.js";
import type { MessageRow } from "../../src/db/runs.js";
import type { AttachmentRef, ResolvedAgentConfig, RunHarnessTurn } from "../../src/db/schema/index.js";
import { memoryReport } from "../helpers/container-memory.js";
import { answerOps, loseAnswer, sandboxHelperRequest, type HostCodeSandbox } from "../helpers/code-sandbox.js";
import { tempDir } from "../helpers/env.js";
import { AGENT_CONFIG, agentRow, FakeDB, FakeSandboxes, makeLoop } from "../helpers/generation.js";
import { toolFixture } from "../helpers/toolbox.js";
import { SandboxError } from "../../src/sandbox/sdk.js";
import { createToolHooks } from "../../src/toolbox/index.js";
import { HARNESS_HELPER, runCodeHelper } from "../../src/toolbox/code.js";
import type { FastifyInstance } from "fastify";
import {
  freePort,
  HANG,
  mcpLine,
  RECORDED_SESSION,
  recordedEvents,
  serveHarnessMcp,
  stubCliSandbox,
  stubsRunning,
} from "../helpers/harness-cli.js";
import { until } from "../helpers/until.js";

const live = generationLive;
const originalStream = live.streamCompletion;
const timing = { ...harnessTurnTiming };
const SUBSCRIBER: ResolvedAgentConfig = { ...AGENT_CONFIG, model: null, harness: "claude-code" };
const HARNESS_READY = { installed: true, version: "9.9.9 (stub)", credential: "secret" };
const listeners: FastifyInstance[] = [];

before(() => {
  harnessTurnTiming.pollMs = 50;
});
after(async () => {
  Object.assign(harnessTurnTiming, timing);
  await Promise.all(listeners.map((listener) => listener.close()));
});

type Row = { seq: number; payload: Record<string, unknown>; metadata: Record<string, unknown> };

/**
 * A generation loop whose run `r_1` is a direct run of a Claude Code subscription agent, on a
 * machine whose sandbox runs `guilds-harness` on this host with the stand-in CLI replaying
 * `lines`, and whose MCP server listens on this host; its harness check finds Claude Code ready
 * unless `check` says otherwise.
 */
async function subscriptionLoop(lines: string[], check: Record<string, unknown> = HARNESS_READY) {
  const stub = stubCliSandbox("claude", lines);
  answerOps(stub.sandbox, { check });
  const db = new FakeDB(configSnapshot(SUBSCRIBER, { tools: [], secrets: [], mcp: [] }, "direct"));
  db.agent.config = { ...SUBSCRIBER };
  const sandboxes = new FakeSandboxes();
  sandboxes.container = stub.sandbox;
  const port = await freePort();
  const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { harnessMcpUrl: `http://127.0.0.1:${port}` });
  listeners.push(await serveHarnessMcp(loop, port));
  const published: string[] = [];
  const publish = loop.events.publish.bind(loop.events);
  loop.events.publish = async (runId, ...event) => {
    published.push(event[0]);
    await publish(runId, ...event);
  };
  const rows = () => (db.messages as Row[]).slice(2);
  const errors = () => db.run.errors as Array<{ operation: string; message: string }>;
  return { ...stub, db, loop, sandboxes, published, rows, errors };
}

/** Resolves once the turn asks `sandbox` for the events after `lines`, all of which it has then kept. */
function turnPast(sandbox: HostCodeSandbox, lines: string[]): Promise<void> {
  const end = Buffer.byteLength(`${lines.join("\n")}\n`);
  const run = sandbox.commands.run;
  return new Promise((resolve) => {
    sandbox.commands.run = async (command, opts) => {
      const request = sandboxHelperRequest(sandbox, command);
      if (request?.op === "poll" && Number(request.offset) >= end) resolve();
      return run(command, opts);
    };
  });
}

/** The clock, which the returned function puts forward by a number of minutes. */
function forwardClock(t: TestContext): (minutes: number) => void {
  const now = Date.now.bind(Date);
  let ahead = 0;
  t.mock.method(Date, "now", () => now() + ahead);
  return (minutes) => {
    ahead += minutes * 60_000;
  };
}

/** Fails every op `op` of the sandbox's helper with `error`, as a helper envelope says it. */
function failOp(sandbox: HostCodeSandbox, op: string, error: string): void {
  const run = sandbox.commands.run;
  sandbox.commands.run = async (command, opts) => {
    if (sandboxHelperRequest(sandbox, command)?.op !== op) {
      return run(command, opts);
    }
    const envelope = Buffer.from(JSON.stringify({ ok: false, error }), "utf8").toString("base64");
    return { exit_code: 0, logs: { stdout: [{ text: envelope }], stderr: [] } };
  };
}

describe("a subscription agent's generation runs a turn of its harness", () => {
  const modelCalls: unknown[] = [];
  before(() => {
    live.streamCompletion = (async function* (request: unknown) {
      modelCalls.push(request);
      yield* [];
    }) as unknown as typeof live.streamCompletion;
  });
  afterEach(() => {
    modelCalls.length = 0;
  });
  after(() => {
    live.streamCompletion = originalStream;
  });

  test("a direct message gets the CLI's messages and tool calls as rows, on the run's system prompt", async () => {
    const { loop, db, calls, rows, errors, published } = await subscriptionLoop(recordedEvents("claude-code"));
    await loop.generator.generate("r_1", 1);

    assert.deepEqual(errors(), []);
    assert.equal(modelCalls.length, 0, "no model is called");
    const kept = rows();
    assert.deepEqual(
      kept.map((row) => row.payload.role),
      ["assistant", "tool", "assistant", "tool", "assistant", "tool", "assistant"],
    );
    assert.equal(kept[0]?.payload.content, "I'll look at the greeting first.");
    assert.deepEqual(kept[0]?.payload.tool_calls, [
      { id: "toolu_01", type: "function", function: { name: "Read", arguments: '{"file_path":"/home/a_1/repos/app/greet.py"}' } },
    ]);
    assert.deepEqual(kept[1]?.payload, { role: "tool", tool_call_id: "toolu_01", content: "1\tprint('hello')\n" });
    assert.equal(kept[1]?.metadata.tool_name, "Read");
    assert.equal(kept[5]?.metadata.tool_name, "Bash");
    assert.match(String(kept[6]?.payload.content), /Should the greeting also name the agent\?$/);
    for (const row of kept) {
      assert.equal(row.metadata.from_harness, "claude-code");
      assert.equal(row.metadata.generation, 1);
    }
    assert.equal(published.filter((name) => name === "message.committed").length, 7);
    assert.deepEqual(
      [kept[6]?.metadata.usage, kept[6]?.metadata.cost_usd, kept[6]?.metadata.cost_source],
      [{ input_tokens: 12, output_tokens: 140, cache_read_tokens: 0 }, 0, "subscription"],
      "the reply records the turn's usage, with no price",
    );
    assert.equal(kept[6]?.metadata.usage_extent, "complete");
    assert.ok(kept.slice(0, 6).every((row) => row.metadata.usage === undefined));
    assert.equal(published[0], "generation.started");
    assert.equal(published.at(-1), "generation.finished");
    assert.equal(db.run.status, "active", "a direct run waits for its next message");
    assert.deepEqual((db.run.metadata as Record<string, unknown>).harness_turn, {
      call_id: "turn_1_r_1",
      generation: 1,
      harness: "claude-code",
      session_id: RECORDED_SESSION,
      log_path: ".runs/r_1/turn_1_r_1.harness.jsonl",
    });

    const [call] = calls();
    assert.ok(call);
    assert.equal(call.system_prompt, "sys", "the run's first row replaces Claude Code's own system prompt");
    assert.ok(call.argv.includes("--system-prompt-file"));
    assert.ok(call.argv.includes("--strict-mcp-config"));
    assert.equal(call.stdin, "use bash twice", "the message that opened the generation is the prompt");
    assert.ok(!call.argv.includes("--resume"), "a new run starts a new session");
    assert.equal(call.argv[call.argv.indexOf("--max-turns") + 1], String(SUBSCRIBER.max_steps), "its turn makes at most max_steps model calls");
  });

  test("a message's image on a box that keeps no images fails the turn at start, and the CLI never runs", async () => {
    const { loop, db, calls, errors } = await subscriptionLoop(recordedEvents("claude-code"));
    const opening = (db.messages as Row[])[1];
    assert.ok(opening);
    opening.metadata = { ...opening.metadata, attachments: [{ id: "att_1", filename: "shot.png", mime: "image/png", kind: "image" }] };
    await loop.generator.generate("r_1", 1);
    assert.deepEqual(
      errors().map((entry) => [entry.operation, entry.message]),
      [["harness.start", "Claude Code did not start: attachments are not configured"]],
    );
    assert.equal(calls().length, 0);
  });

  test("a Claude Code turn that stops at its max_steps ends the generation with generation.max_steps", async () => {
    const recorded = recordedEvents("claude-code");
    const stopped = JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 30, session_id: RECORDED_SESSION, usage: { input_tokens: 40, output_tokens: 9 } });
    const { loop, rows, errors, sandbox } = await subscriptionLoop([...recorded.slice(0, 3), stopped]);
    sandbox.env.HARNESS_STUB_EXIT = "1";
    await loop.generator.generate("r_1", 1);
    assert.deepEqual(errors().map((error) => [error.operation, error.message]), [["generation.max_steps", "max_steps reached"]]);
    assert.equal(rows().at(-1)?.metadata.cost_source, "subscription", "its usage is kept as a finished turn's");
  });

  test("the CLI's events for a call of the orchestrator's MCP server make no row of their own", async () => {
    const session = { parent_tool_use_id: null, session_id: RECORDED_SESSION };
    const mcpCall = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "toolu_mcp", name: "mcp__guilds__note_write", input: { path: "a.md" } }] },
      ...session,
    });
    const mcpResult = JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "toolu_mcp", content: "wrote a.md" }] },
      ...session,
    });
    const [init, ...rest] = recordedEvents("claude-code");
    const { loop, rows, errors } = await subscriptionLoop([init!, mcpCall, mcpResult, ...rest]);
    await loop.generator.generate("r_1", 1);
    assert.deepEqual(errors(), []);
    const kept = rows();
    assert.equal(kept.length, 7, "the recorded turn's rows alone");
    assert.ok(!kept.some((row) => JSON.stringify(row.payload).includes("toolu_mcp")));
  });

  test("the run's next generation resumes the session with the messages added since its reply", async () => {
    const { loop, db, calls } = await subscriptionLoop(recordedEvents("claude-code"));
    await loop.generator.generate("r_1", 1);
    const seq = Math.max(...db.messages.map((row) => Number(row.seq))) + 1;
    db.messages.push({ id: seq + 1, seq, payload: { role: "user", content: "Yes, name the agent too." }, metadata: { generation: 2, source: "ui" }, created_at: new Date() });
    await loop.generator.generate("r_1", 2);
    const [, second] = calls();
    assert.ok(second);
    assert.deepEqual(second.argv.slice(-2), ["--resume", RECORDED_SESSION]);
    assert.equal(second.stdin, "Yes, name the agent too.");
    assert.equal(second.system_prompt, "sys");
    assert.equal((db.run.metadata as { harness_turn?: { call_id: string } }).harness_turn?.call_id, "turn_2_r_1");
  });

  test("a turn whose usage follows a call, or whose reply has no usage after it, keeps both its rows", async () => {
    const recorded = recordedEvents("claude-code");
    const usage = recorded.at(-1)!;
    const { loop, rows } = await subscriptionLoop([...recorded.slice(0, 3), usage]);
    await loop.generator.generate("r_1", 1);
    assert.deepEqual(rows().map((row) => [row.payload.role, row.payload.content, row.metadata.cost_source]), [
      ["assistant", "I'll look at the greeting first.", undefined],
      ["tool", "1\tprint('hello')\n", undefined],
      ["assistant", "", "subscription"],
    ], "with no reply held, an empty reply records the usage");

    const unfinished = await subscriptionLoop(recorded.slice(0, -1));
    await unfinished.loop.generator.generate("r_1", 1);
    const reply = unfinished.rows().at(-1);
    assert.match(String(reply?.payload.content), /Should the greeting also name the agent\?$/, "the held reply is kept when the turn ends");
    assert.equal(reply?.metadata.usage, undefined);
    assert.equal(reply?.metadata.usage_extent, "none", "it says the CLI reported none of the turn's tokens");
  });

  test("a turn stopped before its CLI reported the whole turn records on its reply the tokens of the model calls it reported", async (t) => {
    const forward = forwardClock(t);
    const recorded = recordedEvents("claude-code");
    const called = (line: string, usage: Record<string, number>) => {
      const event = JSON.parse(line) as { message: Record<string, unknown> };
      return JSON.stringify({ ...event, message: { ...event.message, usage } });
    };
    const printed = [
      recorded[0]!,
      called(recorded[1]!, { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 400 }),
      recorded[2]!,
      called(recorded[3]!, { input_tokens: 12, output_tokens: 20, cache_read_input_tokens: 500 }),
    ];
    const { loop, sandbox, rows } = await subscriptionLoop([...printed, HANG]);
    const reported = turnPast(sandbox, printed);
    const generating = loop.generator.generate("r_1", 1);
    await reported;
    forward(SUBSCRIBER.max_turn_minutes);
    await generating;
    const reply = rows().at(-1);
    assert.deepEqual(reply?.payload, { role: "assistant", content: "" }, "an empty reply, after the call's interrupted result");
    assert.deepEqual(
      [reply?.metadata.usage, reply?.metadata.cost_source, reply?.metadata.usage_extent],
      [{ input_tokens: 922, output_tokens: 25, cache_read_tokens: 900 }, "subscription", "partial"],
    );
  });

  test("a cancel stops the CLI mid-tool, and the call it was in gets the interrupted result", async () => {
    const { loop, rows, errors, bin } = await subscriptionLoop([...recordedEvents("claude-code").slice(0, 2), HANG]);
    await loop.beginGeneration("r_1", "a_1");
    loop.generateInBackground("r_1", 1);
    await until("the turn's first message", () => rows().length > 0);
    await loop.cancel("r_1");
    assert.equal(stubsRunning(bin), false, "the CLI was stopped");
    const kept = rows();
    assert.deepEqual(kept.map((row) => row.payload.role), ["assistant", "tool", "assistant"]);
    assert.equal(kept[1]?.payload.content, INTERRUPTED_CONTENT);
    assert.equal(kept[1]?.metadata.from_harness, "claude-code");
    assert.equal(kept[2]?.metadata.usage_extent, "none", "the reply says the CLI reported no tokens before the cancel");
    assert.equal(errors().at(-1)?.operation, "generation.cancelled");
  });

  test("a turn offered the guild's tools whose harness never connected to them records harness.mcp_unconnected", async () => {
    const { loop, db, sandbox, rows, errors } = await subscriptionLoop(recordedEvents("claude-code"));
    sandbox.env.HARNESS_STUB_MCP_CONNECT = "0";
    await loop.generator.generate("r_1", 1);
    assert.deepEqual(errors().map((error) => [error.operation, error.message]), [[
      "harness.mcp_unconnected",
      "Claude Code never connected to the guild's tools on the platform's MCP server, so its turn ran without them. " +
        "Its log is .runs/r_1/turn_1_r_1.harness.jsonl: look there for the MCP server `guilds` left out of its configuration, " +
        "an approval it waited for, or no route from its machine to the orchestrator.",
    ]]);
    assert.equal(rows().length, 7, "what the turn did is kept");
    assert.equal(db.run.status, "active", "a direct run stays open, and its next turn connects anew");
  });

  test("a turn that listed the guild's tools, or was offered none, records nothing of its connection", async () => {
    const listed = await subscriptionLoop([mcpLine("tools/list"), ...recordedEvents("claude-code")]);
    listed.sandbox.env.HARNESS_STUB_MCP_CONNECT = "0";
    await listed.loop.generator.generate("r_1", 1);
    assert.deepEqual(listed.errors(), []);

    const offeredNone = await subscriptionLoop(recordedEvents("claude-code"));
    offeredNone.sandbox.env.HARNESS_STUB_MCP_CONNECT = "0";
    offeredNone.db.run.config_snapshot = { ...(offeredNone.db.run.config_snapshot as Record<string, unknown>), tools: [] };
    await offeredNone.loop.generator.generate("r_1", 1);
    assert.deepEqual(offeredNone.errors(), []);
  });

  test("an unconnected turn that also ended badly records both, how it ended last; a cancelled one records the cancel alone", async () => {
    const failed = await subscriptionLoop(recordedEvents("claude-code"));
    Object.assign(failed.sandbox.env, { HARNESS_STUB_MCP_CONNECT: "0", HARNESS_STUB_EXIT: "1" });
    await failed.loop.generator.generate("r_1", 1);
    assert.deepEqual(failed.errors().map((error) => error.operation), ["harness.mcp_unconnected", "harness.failed"]);

    const cancelled = await subscriptionLoop([...recordedEvents("claude-code").slice(0, 2), HANG]);
    cancelled.sandbox.env.HARNESS_STUB_MCP_CONNECT = "0";
    await cancelled.loop.beginGeneration("r_1", "a_1");
    cancelled.loop.generateInBackground("r_1", 1);
    await until("the turn's first message", () => cancelled.rows().length > 0);
    await cancelled.loop.cancel("r_1");
    assert.deepEqual(cancelled.errors().map((error) => error.operation), ["generation.cancelled"]);
  });

  test("a CLI the kernel ended for memory ends the generation saying so, and one ended for anything else as failed", async () => {
    const reports = { kills: 1, ceilingHits: 1, ceilingMib: 4096, peakMib: 4096 };
    const killed = async (answer: () => ReturnType<typeof memoryReport>) => {
      const stub = await subscriptionLoop(recordedEvents("claude-code"));
      stub.sandbox.env.HARNESS_STUB_EXIT = "137";
      const run = stub.sandbox.commands.run;
      stub.sandbox.commands.run = async (command, opts) => (command.includes("memory.events") ? answer() : run(command, opts));
      await stub.loop.beginGeneration("r_1", "a_1");
      await stub.loop.generator.generate("r_1", 1);
      return stub.errors().map((error) => [error.operation, error.message]);
    };
    assert.deepEqual(await killed(() => memoryReport(reports)), [
      ["harness.out_of_memory", "Claude Code was stopped for memory: the instance reached its 4 GiB ceiling"],
    ]);
    assert.deepEqual((await killed(() => memoryReport({ ...reports, kills: 0 }))).map(([operation]) => operation), ["harness.failed"]);
    const untold = await killed(() => {
      throw new SandboxError("the container does not answer");
    });
    assert.deepEqual(untold.map(([operation]) => operation), ["harness.failed"]);
  });

  test("a CLI that fails ends the generation with harness.failed, keeping what it wrote", async () => {
    const stub = await subscriptionLoop(recordedEvents("claude-code"));
    stub.sandbox.env.HARNESS_STUB_EXIT = "1";
    await stub.loop.generator.generate("r_1", 1);
    assert.equal(stub.errors().at(-1)?.operation, "harness.failed");
    assert.match(String(stub.errors().at(-1)?.message), /^Claude Code's turn failed \(error: exited with code 1\)$/);
    assert.equal(stub.rows().length, 7);
  });

  test("a turn past its agent's max_turn_minutes is stopped and ends the generation with harness.timed_out", async (t) => {
    const forward = forwardClock(t);
    const printed = recordedEvents("claude-code").slice(0, 2);
    const { loop, db, sandbox, rows, errors, bin } = await subscriptionLoop([...printed, HANG]);
    db.run.config_snapshot = { ...(db.run.config_snapshot as Record<string, unknown>), max_turn_minutes: 50 };
    const started = turnPast(sandbox, printed);
    const generating = loop.generator.generate("r_1", 1);
    await started;
    forward(49);
    await turnPast(sandbox, printed);
    assert.deepEqual(errors(), [], "the turn goes on through its fiftieth minute");
    forward(1);
    await generating;
    assert.equal(errors().at(-1)?.operation, "harness.timed_out");
    assert.match(String(errors().at(-1)?.message), /^Claude Code was stopped after 50 minutes\. The run's next turn resumes its session\.$/);
    assert.equal(stubsRunning(bin), false);
    assert.equal(rows().at(-2)?.payload.content, INTERRUPTED_CONTENT);
  });

  test("a schedule run's turn past its max_turn_minutes ends the run, and its error names no next turn", async (t) => {
    const forward = forwardClock(t);
    const printed = recordedEvents("claude-code").slice(0, 2);
    const { loop, db, sandbox, errors } = await subscriptionLoop([...printed, HANG]);
    db.run.kind = "schedule";
    const started = turnPast(sandbox, printed);
    const generating = loop.generator.generate("r_1", 1);
    await started;
    forward(SUBSCRIBER.max_turn_minutes);
    await generating;
    assert.equal(errors().at(-1)?.operation, "harness.timed_out");
    assert.equal(errors().at(-1)?.message, `Claude Code was stopped after ${SUBSCRIBER.max_turn_minutes} minutes.`);
    assert.equal(db.run.status, "completed");
  });

  test("a sandbox that stops answering polls stops the CLI and ends the generation with harness.unresponsive", async () => {
    const { loop, sandbox, errors, bin } = await subscriptionLoop([...recordedEvents("claude-code").slice(0, 2), HANG]);
    failOp(sandbox, "poll", "the sandbox is not answering");
    await loop.generator.generate("r_1", 1);
    assert.equal(errors().at(-1)?.operation, "harness.unresponsive");
    assert.match(String(errors().at(-1)?.message), /^Claude Code stopped answering, so it was stopped\./);
    assert.equal(stubsRunning(bin), false);
  });

  test("a turn whose state is gone ends the generation with harness.lost", async () => {
    const { loop, db, sandbox, errors } = await subscriptionLoop(recordedEvents("claude-code"));
    answerOps(sandbox, { poll: { missing: true } });
    await loop.generator.generate("r_1", 1);
    assert.equal(errors().at(-1)?.operation, "harness.lost");
    assert.equal(db.runtimes.get("a_1")?.retired, true, "nothing says that its harness ended");
    assert.match(String(errors().at(-1)?.message), /^Claude Code's state is gone: its container restarted/);
  });

  test("a CLI that does not start ends the generation with harness.start, its container kept", async () => {
    const { loop, db, sandbox, errors, calls, rows } = await subscriptionLoop(recordedEvents("claude-code"));
    failOp(sandbox, "start", "claude is not installed in this image");
    await loop.generator.generate("r_1", 1);
    assert.equal(errors().at(-1)?.operation, "harness.start");
    assert.match(String(errors().at(-1)?.message), /^Claude Code did not start: claude is not installed in this image$/);
    assert.equal(calls().length, 0);
    assert.equal(rows().length, 0);
    assert.equal(db.runtimes.get("a_1")?.retired, false, "a refused start leaves nothing running");
  });

  test("a harness without a credential fails at start, as a coding agent's does", async () => {
    const { loop, errors, calls } = await subscriptionLoop(recordedEvents("claude-code"), { installed: true, version: "9.9.9", credential: null });
    await loop.generator.generate("r_1", 1);
    assert.equal(errors().at(-1)?.operation, "harness.credential");
    assert.equal(calls().length, 0);
  });
});

describe("a turn lost with the orchestrator", () => {
  test("is ended at boot: its harness stopped once its log is read, its open call interrupted, its session kept, and the tokens its log reported recorded", async () => {
    const [init, first] = recordedEvents("claude-code");
    const event = JSON.parse(first!) as { message: Record<string, unknown> };
    const reported = JSON.stringify({ ...event, message: { ...event.message, usage: { input_tokens: 30, output_tokens: 7, cache_read_input_tokens: 600 } } });
    const { loop, db, sandbox, rows, bin, calls } = await subscriptionLoop([init!, reported, HANG]);
    // What the process that died left: a started turn on the machine, its first row, and its record.
    const ctx = toolFixture({ run_id: "r_1", agent_id: "a_1", guild_id: "g_1", sandbox, secrets: {} });
    await runCodeHelper(ctx.run, createToolHooks(), { op: "start", call_id: "turn_1_r_1", harness: "claude-code", prompt: "use bash twice" }, { helper: HARNESS_HELPER });
    await until("the CLI started", () => calls().length > 0);
    const call = { id: "toolu_01", type: "function", function: { name: "Read", arguments: "{}" } };
    db.messages.push({ id: 3, seq: 2, payload: { role: "assistant", content: "I'll look.", tool_calls: [call] }, metadata: { generation: 1, from_harness: "claude-code" }, created_at: new Date() });
    db.run.metadata = { harness_turn: { call_id: "turn_1_r_1", generation: 1, harness: "claude-code", session_id: null, log_path: ".runs/r_1/turn_1_r_1.harness.jsonl" } };
    await loop.runtimes.start(agentRow());
    await new Promise((resolve) => setTimeout(resolve, 300));

    await loop.reconcile();

    assert.equal(stubsRunning(bin), false, "the harness that kept running is stopped");
    const [interrupted, reply] = rows().slice(-2);
    assert.deepEqual(interrupted?.payload, { role: "tool", tool_call_id: "toolu_01", content: INTERRUPTED_CONTENT });
    assert.equal(interrupted?.metadata.from_harness, "claude-code");
    assert.deepEqual(reply?.payload, { role: "assistant", content: "" });
    assert.deepEqual(
      [reply?.metadata.generation, reply?.metadata.from_harness, reply?.metadata.usage, reply?.metadata.usage_extent],
      [1, "claude-code", { input_tokens: 630, output_tokens: 7, cache_read_tokens: 600 }, "partial"],
    );
    assert.equal((db.run.metadata as { harness_turn?: { session_id: string | null } }).harness_turn?.session_id, RECORDED_SESSION);
    assert.equal(db.run.status, "active", "a direct run stays open for its next message");

    const rowsBefore = rows().length;
    await loop.reconcile();
    assert.equal(rows().length, rowsBefore, "a turn whose reply recorded its tokens records nothing more");
  });

  test("is left alone when its machine is not running, its open call still interrupted", async () => {
    const { loop, db, rows } = await subscriptionLoop(recordedEvents("claude-code"));
    const call = { id: "toolu_01", type: "function", function: { name: "Read", arguments: "{}" } };
    db.messages.push({ id: 3, seq: 2, payload: { role: "assistant", content: "", tool_calls: [call] }, metadata: { generation: 1, from_harness: "claude-code" }, created_at: new Date() });
    db.run.metadata = { harness_turn: { call_id: "turn_1_r_1", generation: 1, harness: "claude-code", session_id: "s_1", log_path: ".runs/r_1/turn_1_r_1.harness.jsonl" } };
    await loop.reconcile();
    assert.equal(rows().at(-1)?.metadata.from_harness, "claude-code");
    assert.equal((db.run.metadata as { harness_turn?: { session_id: string | null } }).harness_turn?.session_id, "s_1");
    assert.equal(db.runtimes.size, 0, "a stopped instance has no container to retire");
  });
});

describe("the container of a harness that was not seen to stop", () => {
  const LOST = { call_id: "turn_1_r_1", generation: 1, harness: "claude-code", session_id: "s_1", log_path: ".runs/r_1/turn_1_r_1.harness.jsonl" };
  /** A loop whose run lost its turn in a running container, before its boot reconciliation. */
  const lostTurn = async () => {
    const lost = await subscriptionLoop(recordedEvents("claude-code"));
    Object.assign(lost.db.run, { instance_id: "a_1", metadata: { harness_turn: LOST } });
    await lost.loop.runtimes.start(agentRow());
    return { ...lost, creation: lost.db.runtimes.get("a_1")?.creation };
  };
  type Lost = Awaited<ReturnType<typeof lostTurn>>;

  test("is used again when the boot confirmed the stop", async () => {
    const { loop, db, sandboxes, creation } = await lostTurn();
    await loop.reconcile();
    assert.equal(db.runtimes.get("a_1")?.retired, false);
    await loop.runtimes.start(agentRow());
    assert.deepEqual([db.runtimes.get("a_1")?.creation, sandboxes.destroyed], [creation, []]);
    loop.runtimes.cancelTimers();
  });

  const unconfirmed: Array<[string, (lost: Lost) => void]> = [
    ["its host could not be read", ({ sandboxes }) => {
      sandboxes.unreadMachines = [agentRow().home_machine_id];
    }],
    ["the container could not be connected to", ({ sandboxes }) => {
      const connect = sandboxes.connectRunning.bind(sandboxes);
      sandboxes.connectRunning = async () => {
        sandboxes.connectRunning = connect;
        return null;
      };
    }],
    ["the connection failed", ({ sandboxes }) => {
      const connect = sandboxes.connectRunning.bind(sandboxes);
      sandboxes.connectRunning = async () => {
        sandboxes.connectRunning = connect;
        throw new SandboxError("the container does not answer");
      };
    }],
    ["its log could not be read", ({ sandbox }) => failOp(sandbox, "poll", "the container does not answer")],
    ["the stop did not go through", ({ sandbox }) => failOp(sandbox, "stop", "the container does not answer")],
  ];
  for (const [cause, arrange] of unconfirmed) {
    test(`is replaced at the instance's next start when at boot ${cause}`, async () => {
      const lost = await lostTurn();
      const { loop, db, sandboxes, creation } = lost;
      arrange(lost);
      await loop.reconcile();
      const row = db.runtimes.get("a_1");
      assert.deepEqual([row?.creation, row?.retired, sandboxes.destroyed], [creation, true, []]);
      sandboxes.unreadMachines = [];
      await loop.runtimes.start(agentRow());
      const next = db.runtimes.get("a_1");
      assert.deepEqual([next?.state, next?.retired, sandboxes.destroyed], ["running", false, ["a_1"]]);
      assert.notEqual(next?.creation, creation);
      loop.runtimes.cancelTimers();
    });
  }

  test("goes with the minute's pass once its host is read, unless a generation has the instance", async () => {
    const { loop, db, sandboxes } = await lostTurn();
    sandboxes.unreadMachines = [agentRow().home_machine_id];
    await loop.reconcile();
    await loop.inspectInstances();
    assert.deepEqual([db.runtimes.size, sandboxes.destroyed], [1, []], "a host that is not read is asked nothing");
    sandboxes.unreadMachines = [];
    await loop.beginGeneration("r_1", "a_1");
    await loop.runtimes.reconcile();
    await loop.inspectInstances();
    assert.deepEqual(sandboxes.destroyed, [], "a claimed instance keeps its container");
    loop.endGeneration("r_1");
    await until("the container is stopped", () => db.runtimes.size === 0);
    assert.deepEqual(sandboxes.destroyed, ["a_1"]);
    loop.runtimes.cancelTimers();
  });

  test("is retired when a turn of this process ends with its harness still running, and kept until then", async () => {
    const { loop, db, sandbox, sandboxes, errors } = await subscriptionLoop([...recordedEvents("claude-code").slice(0, 2), HANG]);
    failOp(sandbox, "poll", "the sandbox is not answering");
    failOp(sandbox, "stop", "the sandbox is not answering");
    await loop.generator.generate("r_1", 1);
    assert.match(String(errors().at(-1)?.message), /It did not stop and may still be running/);
    assert.deepEqual([db.runtimes.get("a_1")?.retired, sandboxes.destroyed], [true, []]);
    loop.runtimes.cancelTimers();
  });

  test("is retired when a turn of this process fails with its harness still running", async () => {
    const { loop, db, sandbox } = await subscriptionLoop([...recordedEvents("claude-code").slice(0, 2), HANG]);
    const merge = db.mergeRunMetadata.bind(db);
    db.mergeRunMetadata = async (runId, extra, now) => {
      if ((extra as { harness_turn?: RunHarnessTurn }).harness_turn?.launching !== true) throw new Error("the database is away");
      await merge(runId, extra, now);
    };
    failOp(sandbox, "stop", "the sandbox is not answering");
    await loop.generator.generate("r_1", 1);
    assert.equal(db.runtimes.get("a_1")?.retired, true);
    loop.runtimes.cancelTimers();
  });
});

describe("a launch whose answer is lost", () => {
  /** A loop whose next launch runs and never answers, its CLI at work until it is stopped, and the run's record of its turn. */
  const lostLaunch = async () => {
    const lost = await subscriptionLoop([...recordedEvents("claude-code").slice(0, 2), HANG]);
    loseAnswer(lost.sandbox, "start", () => until("the CLI started", () => lost.calls().length > 0));
    return { ...lost, turn: () => (lost.db.run.metadata as { harness_turn?: RunHarnessTurn }).harness_turn };
  };

  test("has its harness stopped, and its container kept once the harness was seen to exit", async () => {
    const { loop, db, errors, calls, bin, turn } = await lostLaunch();
    await loop.generator.generate("r_1", 1);
    assert.deepEqual(errors().map((error) => [error.operation, error.message]), [
      ["harness.start", "Claude Code did not start: the connection ended before the answer"],
    ]);
    assert.deepEqual([calls().length, stubsRunning(bin)], [1, false]);
    assert.equal(db.runtimes.get("a_1")?.retired, false);
    assert.deepEqual([turn()?.call_id, turn()?.launching], ["turn_1_r_1", undefined]);
    loop.runtimes.cancelTimers();
  });

  test("has its container retired when the stop does not go through", async () => {
    const { loop, db, sandbox } = await lostLaunch();
    failOp(sandbox, "stop", "the sandbox is not answering");
    await loop.generator.generate("r_1", 1);
    assert.equal(db.runtimes.get("a_1")?.retired, true);
    loop.runtimes.cancelTimers();
  });

  test("has its container retired when the stop finds no turn: it may start yet", async () => {
    const { loop, db, sandbox, calls } = await subscriptionLoop(recordedEvents("claude-code"));
    const run = sandbox.commands.run;
    sandbox.commands.run = async (command, opts) => {
      if (sandboxHelperRequest(sandbox, command)?.op === "start") throw new SandboxError("the container does not answer");
      return run(command, opts);
    };
    await loop.generator.generate("r_1", 1);
    assert.deepEqual([calls().length, db.runtimes.get("a_1")?.retired], [0, true]);
    loop.runtimes.cancelTimers();
  });

  test("is on the run's record from before it is asked, until it is answered", async () => {
    const { loop, db, sandbox } = await subscriptionLoop(recordedEvents("claude-code"));
    const turn = () => (db.run.metadata as { harness_turn?: RunHarnessTurn }).harness_turn;
    const asked: Array<RunHarnessTurn | undefined> = [];
    const run = sandbox.commands.run;
    sandbox.commands.run = async (command, opts) => {
      if (sandboxHelperRequest(sandbox, command)?.op === "start") asked.push(turn());
      return run(command, opts);
    };
    await loop.generator.generate("r_1", 1);
    assert.deepEqual(asked, [{
      call_id: "turn_1_r_1", generation: 1, harness: "claude-code", session_id: null, log_path: ".runs/r_1/turn_1_r_1.harness.jsonl", launching: true,
    }]);
    assert.equal(turn()?.launching, undefined);
  });

  test("and lost with the orchestrator has its container retired at boot when the turn has no state there, once", async () => {
    const { loop, db } = await subscriptionLoop(recordedEvents("claude-code"));
    const launching = { call_id: "turn_1_r_1", generation: 1, harness: "claude-code", session_id: "s_1", log_path: ".runs/r_1/turn_1_r_1.harness.jsonl", launching: true };
    Object.assign(db.run, { instance_id: "a_1", metadata: { harness_turn: launching } });
    await loop.runtimes.start(agentRow());
    await loop.reconcile();
    assert.equal(db.runtimes.get("a_1")?.retired, true);
    const { launching: _launching, ...ended } = launching;
    assert.deepEqual((db.run.metadata as { harness_turn?: RunHarnessTurn }).harness_turn, ended);
    await loop.runtimes.start(agentRow());
    await loop.reconcile();
    assert.equal(db.runtimes.get("a_1")?.retired, false, "the container that took its place is kept");
    loop.runtimes.cancelTimers();
  });
});

describe("a lost harness turn on a host the boot could not read", () => {
  test("is not looked for there, its open call still interrupted", async (t) => {
    const { loop, db, rows, sandboxes } = await subscriptionLoop(recordedEvents("claude-code"));
    const call = { id: "toolu_01", type: "function", function: { name: "Read", arguments: "{}" } };
    db.messages.push({ id: 3, seq: 2, payload: { role: "assistant", content: "", tool_calls: [call] }, metadata: { generation: 1, from_harness: "claude-code" }, created_at: new Date() });
    db.run.metadata = { harness_turn: { call_id: "turn_1_r_1", generation: 1, harness: "claude-code", session_id: "s_1", log_path: ".runs/r_1/turn_1_r_1.harness.jsonl" } };
    await loop.runtimes.start(agentRow());
    sandboxes.unreadMachines = [agentRow().home_machine_id];
    const connects = t.mock.method(sandboxes, "connectRunning");
    await loop.reconcile();
    assert.equal(connects.mock.callCount(), 0);
    assert.equal(rows().at(-1)?.metadata.from_harness, "claude-code");
    loop.runtimes.cancelTimers();
  });
});

describe("a harness turn's prompt and outcome", () => {
  const row = (seq: number, payload: Record<string, unknown>, metadata: Record<string, unknown> = {}): MessageRow =>
    ({ id: seq, run_id: "r", seq, payload, metadata, created_at: "", cost_usd: null }) as unknown as MessageRow;
  const image = (id: string, filename: string) => ({ id, filename, mime: "image/png", kind: "image" });

  test("the prompt is the user messages since the run's last reply, after the system prompt", () => {
    const rows = [
      row(0, { role: "system", content: "sys" }),
      row(1, { role: "user", content: "first" }),
      row(2, { role: "assistant", content: "done" }),
      row(3, { role: "user", content: "second" }),
      row(4, { role: "user", content: "third" }),
    ];
    assert.deepEqual(harnessTurnPrompt(rows, "/home/a_1"), { system: "sys", prompt: "second\n\nthird" });
    assert.deepEqual(harnessTurnPrompt(rows.slice(0, 2), "/home/a_1"), { system: "sys", prompt: "first" });
  });

  test("each image of the opening messages is named by its path in the agent's home, under the message it came with", () => {
    const rows = [
      row(0, { role: "system", content: "sys" }),
      row(1, { role: "user", content: "old" }, { attachments: [image("att_old", "old.png")] }),
      row(2, { role: "assistant", content: "done" }),
      row(3, { role: "user", content: "What is on these?" }, { attachments: [image("att_1", "shot.png"), image("att_2", "chart.png")] }),
      row(4, { role: "user", content: "" }, { attachments: [image("att_3", "only.png")] }),
    ];
    assert.deepEqual(harnessTurnPrompt(rows, "/home/a_1").prompt, [
      "What is on these?",
      "Attached image: /home/a_1/.runs/r/attachments/att_1/shot.png",
      "Attached image: /home/a_1/.runs/r/attachments/att_2/chart.png",
      "",
      "Attached image: /home/a_1/.runs/r/attachments/att_3/only.png",
    ].join("\n"));
    assert.deepEqual(runAttachments(rows).map((ref) => ref.id), ["att_old", "att_1", "att_2", "att_3"], "every image of the run is placed for the turn");
    assert.equal(attachmentHomePath("r_1", image("att_1", "shot.png") as AttachmentRef), ".runs/r_1/attachments/att_1/shot.png");
  });

  /** A generation `generation` of a Claude Code run of `kind` with `metadata`, whose turn could run 30 minutes. */
  const generationOf = (kind: string, metadata: Record<string, unknown> = {}, generation = 1) =>
    ({ runId: "r", generation, run: { kind, metadata }, snapshot: { harness: "claude-code", max_turn_minutes: 30 } }) as unknown as SubscriptionGeneration;

  test("each way a turn ends names its run error, and a clean exit none", () => {
    const failure = (ending: Parameters<typeof harnessTurnFailure>[1]) => harnessTurnFailure(generationOf("direct"), ending, ".runs/r/t.harness.jsonl");
    assert.equal(failure({ settled: "exited", stopped: null, result: { exit_code: 0, is_error: false } }), null);
    assert.equal(failure({ settled: "exited", stopped: null, result: { exit_code: 0, is_error: true, events: 3, error: "Not logged in" } })?.code, "harness.failed");
    assert.equal(failure({ settled: "missing", stopped: null, result: null })?.code, "harness.lost");
    assert.equal(failure({ settled: "unreadable", stopped: null, result: null })?.code, "harness.lost");
    assert.equal(failure({ settled: "unresponsive", stopped: true, result: null })?.code, "harness.unresponsive");
    assert.equal(failure({ settled: "cancelled", stopped: true, result: null }), null);
    const unstopped = failure({ settled: "timed_out", stopped: false, result: null });
    assert.equal(unstopped?.code, "harness.timed_out");
    assert.match(String(unstopped?.message), /It did not stop and may still be running; its log is \.runs\/r\/t\.harness\.jsonl\.$/);
  });

  test("a CLI was ended from outside when it exited on SIGKILL or nothing recorded how it exited", () => {
    const killed = (settled: "exited" | "missing", exit_code: number | null) => isCliKilled({ settled, stopped: null, result: { exit_code } });
    assert.deepEqual([-9, 137, null, 0, 1].map((code) => killed("exited", code)), [true, true, true, false, false]);
    assert.equal(isCliKilled({ settled: "exited", stopped: null, result: null }), true);
    assert.equal(killed("missing", -9), false);
  });

  test("a turn cut short says the run's next turn resumes its session only in a run that stays open for one", () => {
    const timedOut = { settled: "timed_out", stopped: true, result: null } as const;
    const message = (gen: SubscriptionGeneration) => harnessTurnFailure(gen, timedOut, ".runs/r/t.harness.jsonl")?.message;
    const resumes = "Claude Code was stopped after 30 minutes. The run's next turn resumes its session.";
    const ends = "Claude Code was stopped after 30 minutes.";
    assert.equal(message(generationOf("direct")), resumes);
    assert.equal(message(generationOf("schedule", { resumed_at: "2026-01-01T00:00:00.000Z" })), resumes, "a resumed run stays open");
    assert.equal(message(generationOf("group")), ends);
    assert.equal(message(generationOf("schedule")), ends);
    assert.equal(message(generationOf("direct", { wake_reopened_generation: 2 }, 2)), ends, "a run a wake-up reopened completes again");
    assert.equal(harnessTurnFailure(generationOf("direct"), { settled: "unreadable", stopped: null, result: null }, "")?.message, "Claude Code exited, and its result could not be read.");
  });
});
