import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { generationLive } from "../../src/generation/completion.js";
import { NOTE_TOOLS } from "../../src/seed/catalog.js";
import { SCRIPT_TOOLS } from "../../src/toolbox/script.js";
import { SCRIPT_ARGS_ENV, launcherCommand } from "../../src/scripts/materialise.js";
import { tempDir } from "../helpers/env.js";
import {
  AGENT_CONFIG,
  agentConfig,
  completionReply,
  FakeCommands,
  FakeDB,
  FakeSandboxes,
  fakeStream,
  makeLoop,
  parsedState,
  scheduleRow,
  seededLoop,
} from "../helpers/generation.js";
import { HOME, restoreBindings, scriptOperator, waitTask, withoutWorkspaceMeasure, workspaceMeasureCount } from "../helpers/generation-suite.js";

const live = generationLive;

after(restoreBindings);

describe("generation offers", { concurrency: 1 }, () => {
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
      "routines_create_cron",
      "routines_create_window",
      "routines_list",
      "routines_update",
      "routines_pause",
      "routines_resume",
      "routines_delete",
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
});
