import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { ResolvableBinding } from "../../src/access/index.js";
import type { ResolvedAgentConfig, RunMcpConnection, RunScriptSnapshot, ToolCall } from "../../src/db/schema/index.js";
import { generationLive } from "../../src/generation/completion.js";
import { HarnessMcpServer, type HarnessMcpDatabase } from "../../src/generation/harness-mcp.js";
import type { SubscriptionGeneration } from "../../src/generation/harness-loop.js";
import {
  mcpIndex,
  snapshotOfferedNames,
  snapshotOfferedTools,
  toolSchemaName,
  withFirstClassScriptTools,
} from "../../src/generation/offered-tools.js";
import { configSnapshot } from "../../src/generation/snapshot.js";
import { ToolCalls, type GenerationTools, type ToolCallsServices } from "../../src/generation/tool-calls.js";
import type { JsonObject } from "../../src/lib/json.js";
import type { FunctionTool } from "../../src/lib/tool-schema.js";
import { launcherCommand } from "../../src/scripts/materialise.js";
import { Scripts } from "../../src/scripts/catalog.js";
import { NATIVE_TOOL_NAMES as RESERVED_NATIVE_NAMES, scriptSourceHash } from "../../src/scripts/validation.js";
import { toolSpellings } from "../../src/seed/catalog.js";
import { dynamicScriptTools, firstClassScriptSchemas, invokeTool, NATIVE_TOOL_NAMES, schemasFor } from "../../src/toolbox/index.js";
import type { ToolServices } from "../../src/toolbox/services.js";
import { tempDir } from "../helpers/env.js";
import {
  AGENT_CONFIG,
  agentRow,
  completionCalling,
  completionReply,
  FakeDB,
  FakeSandboxes,
  makeLoop,
  MemoryScriptDB,
  toolCall,
} from "../helpers/generation.js";
import { HOME, restoreBindings, scriptOperator, withoutWorkspaceMeasure } from "../helpers/generation-suite.js";
import { toolFixture } from "../helpers/toolbox.js";

after(restoreBindings);

const SPELLINGS = toolSpellings("routines_delete");
const DELETE_ARGUMENTS = { schedule_id: "sch_1" };
const PARAMETERS = { type: "object" as const, properties: { text: { type: "string" as const } }, required: ["text"] };
const CONNECTION_TOOL = "github_get_issue";
const CONNECTIONS: RunMcpConnection[] = [
  { connection_id: "conn_1", server_id: "srv_1", slug: "github", tools: [{ name: CONNECTION_TOOL, remote_name: "get_issue" }] },
];
const connectionSchema: FunctionTool = {
  type: "function",
  function: { name: CONNECTION_TOOL, description: "the connection's tool", parameters: { type: "object" } },
};

/** A stored script with parameters, called `name`. */
function storedScript(name: string): RunScriptSnapshot {
  const source = "print('script')\n";
  return { id: `script_${name}`, name, description: `the ${name} script`, parameters: PARAMETERS, source, source_hash: scriptSourceHash(source) };
}

/** The schema a snapshot holds for a script frozen as a tool of its own. */
function scriptSchema(name: string): FunctionTool {
  return { type: "function", function: { name, description: `the ${name} script`, parameters: PARAMETERS } };
}

function nativeSchema(name: string): FunctionTool {
  const [schema] = schemasFor([name]);
  assert.ok(schema);
  return schema;
}

/** A run that pins `scripts` and offers `offered`, the routines its native tool deleted, and the commands it ran. */
function collidingRun(scripts: RunScriptSnapshot[], offered: string[], connectionNames: string[] = []) {
  const deleted: string[] = [];
  const commands: string[] = [];
  const ctx = toolFixture({
    run_id: "r_1",
    agent_id: "a_1",
    guild_id: "g_1",
    sandbox: {
      commands: {
        async run(command) {
          commands.push(command);
          return { exit_code: 0, logs: { stdout: [{ text: "script ran" }], stderr: [] } };
        },
      },
    },
    secrets: {},
    schedules: {
      delete: async (_actor: unknown, _agentId: string, id: string) => {
        deleted.push(id);
        return { id };
      },
    } as unknown as ToolServices["schedules"],
    run_scripts: scripts,
    dynamic_tools: dynamicScriptTools(scripts, connectionNames),
    connection_tool_names: connectionNames,
    offered_tools: new Set(offered),
  });
  const call = async (name: string, args: JsonObject) => {
    const [payload, metadata] = await invokeTool(ctx.services, ctx.run, ctx.hooks, toolCall("call_1", name, args));
    return { content: payload.content, error: metadata.error };
  };
  return { ctx, call, deleted, commands };
}

test("script names are checked against every registered native tool", () => {
  assert.deepEqual([...RESERVED_NATIVE_NAMES].sort(), [...NATIVE_TOOL_NAMES].sort());
});

for (const name of SPELLINGS) {
  test(`a script named ${name} does not grant the native tool`, async () => {
    const { call, deleted, commands } = collidingRun([storedScript(name)], ["script_run"]);
    for (const spelling of SPELLINGS) {
      const refused = await call(spelling, DELETE_ARGUMENTS);
      assert.equal(refused.error, "tool routines_delete is not offered this run");
    }
    assert.deepEqual(deleted, []);
    assert.deepEqual(commands, []);
  });

  test(`the granted native tool runs, not the script named ${name}`, async () => {
    const { call, deleted, commands } = collidingRun([storedScript(name)], ["script_run", "routines_delete"]);
    for (const spelling of SPELLINGS) {
      assert.deepEqual(await call(spelling, DELETE_ARGUMENTS), { content: "deleted sch_1", error: null });
    }
    assert.deepEqual(deleted, ["sch_1", "sch_1"]);
    assert.deepEqual(commands, []);
  });

  test(`script_run runs the script named ${name} while script_run is offered`, async () => {
    const offered = collidingRun([storedScript(name)], ["script_run"]);
    assert.deepEqual(await offered.call("script_run", { name }), { content: "script ran", error: null });
    assert.deepEqual(offered.commands, [launcherCommand(HOME, name)]);
    assert.deepEqual(offered.deleted, []);

    const withheld = collidingRun([storedScript(name)], ["note_find"]);
    assert.equal((await withheld.call("script_run", { name })).error, "tool script_run is not offered this run");
    assert.deepEqual(withheld.commands, []);
  });

  test(`a script named ${name} never replaces or adds the native tool's schema`, () => {
    const scripts = [storedScript(name), storedScript("greet")];
    const native = [nativeSchema("script_run"), nativeSchema("routines_delete")];
    assert.deepEqual(withFirstClassScriptTools(native, scripts, true, []), [...native, scriptSchema("greet")]);
    assert.deepEqual(withFirstClassScriptTools([nativeSchema("script_run")], scripts, true, []), [
      nativeSchema("script_run"),
      scriptSchema("greet"),
    ]);
    assert.deepEqual(withFirstClassScriptTools(native, scripts, false, []), native);
  });

  test(`a snapshot that froze a script named ${name} offers the native tool only when it froze that too`, () => {
    const scripts = [storedScript(name), storedScript("greet")];
    const ungranted = [nativeSchema("script_run"), scriptSchema(name), scriptSchema("greet")];
    assert.deepEqual(snapshotOfferedTools(ungranted, scripts).map(toolSchemaName), ["script_run", "greet"]);
    assert.equal(snapshotOfferedNames(ungranted, scripts).has("routines_delete"), false);

    const native = [nativeSchema("script_run"), nativeSchema("routines_delete")];
    for (const granted of [[...native, scriptSchema(name)], [scriptSchema(name), ...native]]) {
      const offered = snapshotOfferedTools(granted, scripts);
      assert.deepEqual(offered, native, "the native tool keeps its own schema");
      assert.deepEqual(snapshotOfferedTools(offered, scripts), offered);
    }
  });
}

test("a new run freezes no script under a native or connection tool's name", () => {
  const scripts = [...SPELLINGS, CONNECTION_TOOL, "greet"].map(storedScript);
  const access = {
    tools: ["script_run", "routines_delete"],
    secrets: [],
    mcp: [
      {
        connection_id: "conn_1",
        server_id: "srv_1",
        slug: "github",
        tools: [{ name: CONNECTION_TOOL, remote_name: "get_issue", schema: connectionSchema }],
      },
    ],
  } as unknown as Parameters<typeof configSnapshot>[1];
  const config = { ...AGENT_CONFIG, browser: false } as unknown as ResolvedAgentConfig;
  const snapshot = configSnapshot(config, access, "direct", scripts);
  assert.deepEqual(snapshot.tools, [
    nativeSchema("script_run"),
    nativeSchema("routines_delete"),
    nativeSchema("report_issue"),
    connectionSchema,
    scriptSchema("greet"),
  ]);
  assert.deepEqual(snapshot.scripts, scripts, "the stored scripts are pinned as they are");
});

test("a script with a name of its own is offered and runs as a tool", async () => {
  const { call, commands } = collidingRun([storedScript("greet"), storedScript("routines_delete")], ["script_run"]);
  assert.deepEqual(firstClassScriptSchemas([storedScript("greet")]), [scriptSchema("greet")]);
  assert.deepEqual(await call("greet", { text: "hi" }), { content: "script ran", error: null });
  assert.deepEqual(commands, [launcherCommand(HOME, "greet")]);
});

test("deleting a script named like a native tool leaves the native tool's grant", async () => {
  const { ctx, call, deleted } = collidingRun([storedScript("routines_delete")], ["script_delete", "routines_delete"]);
  const db = new MemoryScriptDB();
  db.rows.push({ ...storedScript("routines_delete"), agent_id: "a_1", created_at: "2026-10-12T09:00:00.000Z", updated_at: "2026-10-12T09:00:00.000Z" });
  ctx.services.scripts = new Scripts(db);
  ctx.run.artifact_actor = scriptOperator;
  assert.equal((await call("script_delete", { name: "routines_delete" })).error, null);
  assert.deepEqual(ctx.run.run_scripts, []);
  assert.equal((await call("routines_delete", DELETE_ARGUMENTS)).error, null);
  assert.deepEqual(deleted, ["sch_1"]);
});

/** The tool calls of the run of `ctx`, its connections answered by a pool that records each remote call. */
function recordedToolCalls(services: ToolServices) {
  const remote: string[] = [];
  const toolCalls = new ToolCalls({
    db: { getAgent: async () => null, getRun: async () => null, listMessages: async () => [] },
    mcp: {
      database: { getMcpConnection: async () => ({ mcp_server_id: "srv_1" }), getMcpServer: async () => ({}) },
      call: async (_connection: unknown, _server: unknown, request: { tool: string }) => {
        remote.push(request.tool);
        return "from the connection";
      },
    },
    machines: { agentWorkspace: async () => null },
    events: { commitMessage: async () => ({ seq: 1 }) },
    tools: services,
  } as unknown as ToolCallsServices);
  return { toolCalls, remote };
}

test("a script named like a connection tool neither reaches the connection nor takes its place", async () => {
  const scripts = [storedScript(CONNECTION_TOOL)];
  const turn = { runId: "r_1", generation: 1, log: { run_id: "r_1" } };
  const toolsOf = ({ ctx }: ReturnType<typeof collidingRun>): GenerationTools => ({
    run: ctx.run,
    hooks: ctx.hooks,
    schemas: [],
    secrets: {},
    connections: mcpIndex(CONNECTIONS),
    maxToolCalls: 10,
  });
  const request: ToolCall = toolCall("call_1", CONNECTION_TOOL, { text: "hi" });

  const revoked = collidingRun(scripts, ["script_run"], [CONNECTION_TOOL]);
  // The script's own tool, as a run holds it that was given no connection names.
  revoked.ctx.run.dynamic_tools = dynamicScriptTools(scripts);
  const refusing = recordedToolCalls(revoked.ctx.services);
  const [, refusal] = await refusing.toolCalls.executeHarnessCall(turn, toolsOf(revoked), request);
  assert.equal(refusal.error, `tool ${CONNECTION_TOOL} is not offered this run`);
  assert.deepEqual(refusing.remote, []);
  assert.deepEqual(revoked.commands, []);

  const granted = collidingRun(scripts, ["script_run", CONNECTION_TOOL], [CONNECTION_TOOL]);
  assert.deepEqual(granted.ctx.run.dynamic_tools, {});
  const answering = recordedToolCalls(granted.ctx.services);
  const [answer] = await answering.toolCalls.executeHarnessCall(turn, toolsOf(granted), request);
  assert.match(answer.content, /^from the connection/);
  assert.deepEqual(answering.remote, ["get_issue"]);
  assert.deepEqual(granted.commands, []);

  const offered = [nativeSchema("script_run"), connectionSchema];
  assert.deepEqual(withFirstClassScriptTools(offered, scripts, true, [CONNECTION_TOOL]), offered);
  assert.deepEqual(await granted.call("script_run", { name: CONNECTION_TOOL }), { content: "script ran", error: null });
});

/** An agent's binding of the native tool stored under `catalogId`. */
function binding(catalogId: string, enabled: boolean): ResolvableBinding {
  return { catalog_kind: "native_tool", catalog_id: catalogId, scope: "agent", scope_id: "a_1", enabled, connection_id: null };
}

/**
 * A harness's requests to the MCP server for a run that pins a script named `name`. The generation
 * offers `native`, and `frozen` says whether its snapshot also froze the script's schema.
 */
function harnessRun(name: string, native: string[], frozen: boolean) {
  const scripts = [storedScript(name)];
  const tools = native.map(nativeSchema);
  const snapshot = { tools: frozen ? [...tools, scriptSchema(name)] : tools, scripts };
  const run = collidingRun(scripts, [...snapshotOfferedNames(snapshot.tools, scripts)]);
  const { toolCalls } = recordedToolCalls(run.ctx.services);
  const agent = agentRow({ id: "a_1", org_id: "o_1", guild_id: "g_1", config: { ...AGENT_CONFIG } });
  const bindings = [binding("script_run", true), binding("schedule_delete", native.includes("routines_delete"))];
  const db = {
    getAgent: async () => agent,
    listBindingsCovering: async () => bindings,
    listMessages: async () => [],
  } as unknown as HarnessMcpDatabase;
  const server = new HarnessMcpServer({ db, toolCalls }, "http://172.17.0.1:8090");
  const gen = {
    runId: "r_1",
    generation: 1,
    log: { run_id: "r_1" },
    run: { id: "r_1", kind: "direct" },
    agent,
    source: "subscription",
    snapshot,
  } as unknown as SubscriptionGeneration;
  const { access } = server.open(gen, {
    run: run.ctx.run,
    hooks: run.ctx.hooks,
    schemas: withFirstClassScriptTools(snapshotOfferedTools(snapshot.tools, scripts), scripts, true, []),
    secrets: {},
    connections: new Map(),
    maxToolCalls: 10,
  });
  const request = async (method: string, params: JsonObject = {}) =>
    JSON.stringify(await server.answer("a_1", `Bearer ${access.token}`, { jsonrpc: "2.0", id: 1, method, params }));
  return { ...run, bindings, request };
}

for (const name of SPELLINGS) {
  for (const frozen of [false, true]) {
    const held = frozen ? "froze as a tool" : "pins";

    test(`a harness cannot call the native tool through a script named ${name} its run ${held}`, async () => {
      const { request, deleted, commands } = harnessRun(name, ["script_run"], frozen);
      assert.doesNotMatch(await request("tools/list"), /"name":"(routines|schedule)_delete"/);
      for (const spelling of SPELLINGS) {
        assert.match(await request("tools/call", { name: spelling, arguments: DELETE_ARGUMENTS }), /unknown tool/);
      }
      assert.deepEqual(deleted, []);
      assert.deepEqual(commands, []);
      assert.match(await request("tools/call", { name: "script_run", arguments: { name } }), /script ran/);
      assert.deepEqual(commands, [launcherCommand(HOME, name)]);
    });

    test(`a harness reaches the granted native tool, not the script named ${name} its run ${held}, until it is revoked`, async () => {
      const { request, bindings, deleted, commands } = harnessRun(name, ["script_run", "routines_delete"], frozen);
      const listed = await request("tools/list");
      assert.ok(listed.includes(JSON.stringify(nativeSchema("routines_delete").function.description)));
      assert.ok(!listed.includes(`the ${name} script`));
      for (const spelling of SPELLINGS) {
        assert.match(await request("tools/call", { name: spelling, arguments: DELETE_ARGUMENTS }), /deleted sch_1/);
      }
      assert.deepEqual(deleted, ["sch_1", "sch_1"]);

      bindings[1] = binding("schedule_delete", false);
      assert.match(await request("tools/call", { name, arguments: DELETE_ARGUMENTS }), /unknown tool/);
      assert.doesNotMatch(await request("tools/list"), /"name":"(routines|schedule)_delete"/);
      assert.equal(deleted.length, 2);
      assert.deepEqual(commands, []);
    });
  }
}

test("a generation of a run that froze a script under a native name offers neither while the native tool was not granted", async () => {
  const stored = [storedScript("routines_delete"), storedScript("greet")];
  const db = new FakeDB({
    tools: [nativeSchema("script_run"), nativeSchema("report_issue"), scriptSchema("routines_delete"), scriptSchema("greet")],
    scripts: stored,
  });
  const sandboxes = new FakeSandboxes();
  const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
  const offers: string[][] = [];
  const planned = [
    toolCall("call_1", "routines_delete", { text: "x" }),
    toolCall("call_2", "greet", { text: "x" }),
    toolCall("call_3", "script_run", { name: "routines_delete" }),
  ];
  generationLive.streamCompletion = async function* stream(options) {
    offers.push(((options.tools ?? []) as FunctionTool[]).map(toolSchemaName));
    yield ["done", offers.length === 1 ? completionCalling(planned) : completionReply("done")];
  };
  await loop.generator.generate("r_1", 1);
  assert.deepEqual(offers[0], ["script_run", "report_issue", "greet"]);
  const results = db.messages.flatMap((row) => {
    const payload = row.payload as { role: string; content: string };
    return payload.role === "tool" ? [payload.content.split("\n")[0]] : [];
  });
  assert.equal(results[0], "ERROR: tool routines_delete is not offered this run");
  assert.deepEqual(withoutWorkspaceMeasure(sandboxes.commands.commands), [
    launcherCommand(HOME, "greet"),
    launcherCommand(HOME, "routines_delete"),
  ]);
  assert.deepEqual((db.run.config_snapshot as { scripts: unknown }).scripts, stored, "the snapshot is left as it is");
});
