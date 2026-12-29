import assert from "node:assert/strict";
import { test } from "node:test";
import { newInstanceId } from "../../src/db/instances.js";
import { modelSourceOf } from "../../src/db/schema/index.js";
import { encryptPayload } from "../../src/credentials/crypto.js";
import {
  INTERRUPTED_CONTENT,
  guildsToolCalls,
  interruptionRecord,
  pendingToolCalls,
} from "../../src/generation/tool-calls.js";
import { interruptedHarnessToolRecord } from "../../src/generation/harness-rows.js";
import { configSnapshot } from "../../src/generation/snapshot.js";
import { mcpIndex } from "../../src/generation/offered-tools.js";
import { mcpRedactions } from "../../src/generation/run-secrets.js";
import { maintenanceRun } from "../../src/generation/maintenance.js";
import { workspaceMaxMib } from "../../src/generation/workspace.js";
import { offeredToolNames } from "../../src/toolbox/offered.js";
import { HEX_MASTER_KEY } from "../helpers/env.js";
import { connectionRow } from "../helpers/servers.js";
import { AGENT_CONFIG, agentRow, FakeCommands, runSnapshot, toolCall } from "../helpers/generation.js";

test("workspaceMaxMib uses a positive integer env value and otherwise the default", () => {
  assert.equal(workspaceMaxMib({ WORKSPACE_MAX_MIB: "512" }), 512);
  assert.equal(workspaceMaxMib({ WORKSPACE_MAX_MIB: "0" }), 10240);
  assert.equal(workspaceMaxMib({}), 10240);
});

test("platform work for an agent loaded as a second instance runs as that instance, in its home", () => {
  const instanceId = newInstanceId();
  const run = maintenanceRun("r_1", agentRow({ instance_id: instanceId }), { id: "sbx_1", commands: new FakeCommands() });
  assert.deepEqual([run.agent_id, run.instance_id, run.agent_home], ["a_1", instanceId, `/home/${instanceId}`]);
});

test("offeredToolNames drops memory, schedule, and secret_request when those flags are off", () => {
  const names = offeredToolNames(
    ["note_find", "memory_write", "schedule_list", "secret_request"],
    { memory: false, schedules: false, direct: false },
  );
  assert.deepEqual(names, ["note_find", "report_issue"]);
});

test("pendingToolCalls ignores assistant calls without ids and keeps first-seen order", () => {
  const pending = pendingToolCalls([
    {
      payload: {
        role: "assistant",
        content: "",
        tool_calls: [toolCall("", "note_get"), toolCall("call_b", "note_write"), toolCall("call_a", "note_find")],
      },
      metadata: { generation: 2 },
    },
  ]);
  assert.deepEqual(
    pending.map(([call]) => call.id),
    ["call_b", "call_a"],
  );
});

test("pendingToolCalls leaves unmatched tool rows out of the pending map", () => {
  const pending = pendingToolCalls([
    {
      payload: {
        role: "assistant",
        content: "",
        tool_calls: [toolCall("call_1", "note_find")],
      },
      metadata: { generation: 1 },
    },
    { payload: { role: "tool", tool_call_id: "call_other", content: "ok" }, metadata: {} },
  ]);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.[0].id, "call_1");
});

test("guildsToolCalls counts tool role rows only", () => {
  assert.equal(
    guildsToolCalls([
      { payload: { role: "assistant", content: "" }, metadata: {} },
      { payload: { role: "tool", tool_call_id: "call_1", content: "" }, metadata: {} },
      { payload: { role: "tool", tool_call_id: "call_2", content: "" }, metadata: {} },
      { payload: { role: "user", content: "" }, metadata: {} },
    ]),
    2,
  );
});

test("guildsToolCalls leaves out the results of a harness's own tools, interrupted ones included", () => {
  const [interrupted, interruptedMetadata] = interruptedHarnessToolRecord(toolCall("toolu_2", "Bash"), 1, "claude-code");
  assert.equal(
    guildsToolCalls([
      { payload: { role: "tool", tool_call_id: "mcp_1", content: "" }, metadata: { tool_name: "note_write" } },
      { payload: { role: "tool", tool_call_id: "toolu_1", content: "" }, metadata: { from_harness: "claude-code" } },
      { payload: interrupted, metadata: interruptedMetadata },
    ]),
    1,
  );
});

test("interruptionRecord writes interrupted content and exit_code for shell", () => {
  const [payload, metadata] = interruptionRecord(toolCall("call_1", "shell"), 4);
  assert.equal(payload.content, INTERRUPTED_CONTENT);
  assert.equal(payload.tool_call_id, "call_1");
  assert.equal(metadata.tool_name, "shell");
  assert.equal(metadata.exit_code, null);
  assert.equal(metadata.error, "execution interrupted");
});

test("interruptionRecord omits exit_code for non-shell tools", () => {
  const [, metadata] = interruptionRecord(toolCall("call_2", "note_find"), 1);
  assert.equal(metadata.tool_name, "note_find");
  assert.equal("exit_code" in metadata, false);
});

test("mcpIndex maps each connection tool to its connection and remote name, never a native tool", () => {
  const index = mcpIndex([
    {
      connection_id: "conn_1",
      server_id: "srv_notion",
      slug: "notion",
      tools: [
        { name: "note_find", remote_name: "search" },
        { name: "notion_search", remote_name: "search" },
      ],
    },
  ]);
  assert.deepEqual(index, new Map([["notion_search", ["conn_1", "search"]]]));
});

test("configSnapshot offers each connection tool's schema and keeps the connection's tools by name", () => {
  const schema = { type: "function" as const, function: { name: "ok", description: "", parameters: { type: "object" } } };
  const snapshot = configSnapshot(AGENT_CONFIG, {
    tools: [],
    secrets: [],
    mcp: [
      {
        connection_id: "conn_1",
        server_id: "srv_notion",
        slug: "notion",
        tools: [{ name: "ok", remote_name: "r", schema }],
      },
    ],
  }, "schedule");
  assert.equal(snapshot.tools.includes(schema), true);
  assert.deepEqual(snapshot.mcp[0]?.tools, [{ name: "ok", remote_name: "r" }]);
});

test("configSnapshot keeps the model that states the run's model source, and stores no source apart", () => {
  const access = { tools: [], secrets: [], mcp: [] };
  assert.equal(modelSourceOf(configSnapshot(AGENT_CONFIG, access, "schedule")).kind, "key");
  const subscription = configSnapshot({ ...AGENT_CONFIG, model: null, harness: "codex" }, access, "schedule");
  assert.equal(subscription.model, null);
  assert.equal(modelSourceOf(subscription).kind, "subscription");
  assert.equal("model_source" in subscription, false);
});

test("a subscription agent's run offers what a key agent's with its access and switches would, and its connections", () => {
  const schema = { type: "function" as const, function: { name: "ok", description: "", parameters: { type: "object" } } };
  const access = {
    tools: ["note_find", "group_post", "memory_write", "schedule_list", "secret_request", "script_run", "wake_after"],
    secrets: [{ id: "sec_1", name: "CLAUDE_CODE_OAUTH_TOKEN", description: "" }],
    mcp: [{ connection_id: "conn_1", server_id: "srv_notion", slug: "notion", tools: [{ name: "ok", remote_name: "r", schema }] }],
  };
  const subscriber = { ...AGENT_CONFIG, model: null, harness: "claude-code" as const, browser: true };
  for (const kind of ["direct", "schedule"] as const) {
    const subscription = configSnapshot(subscriber, access, kind);
    const keyed = configSnapshot({ ...subscriber, model: "openai/gpt-5", harness: null }, access, kind);
    assert.deepEqual(subscription.tools, keyed.tools, kind);
    assert.deepEqual(subscription.mcp, keyed.mcp);
  }
  const direct = configSnapshot(subscriber, access, "direct");
  assert.ok(direct.tools.some((tool) => tool.function.name === "report_issue"));
  assert.ok(direct.tools.some((tool) => tool.function.name === "browser_navigate"), "the browser tools run in the orchestrator");
  assert.ok(direct.tools.some((tool) => tool.function.name === "ok"), "and the connection's tools");
  assert.deepEqual(direct.secrets, access.secrets, "its secrets still reach its environment");
});

test("mcpRedactions skips missing connections and decrypt failures", async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const [ciphertext, nonce] = encryptPayload({ access_token: "tok-live" });
  const connection = (id: string) => ({ connection_id: id, server_id: "srv", slug: "srv", tools: [] });
  const values = await mcpRedactions(
    {
      async getMcpConnection(connectionId: string) {
        if (connectionId === "missing") {
          return null;
        }
        if (connectionId === "broken") {
          return connectionRow({ id: connectionId, ciphertext: Buffer.from("nope"), nonce: Buffer.alloc(12) });
        }
        return connectionRow({ id: connectionId, ciphertext, nonce });
      },
    },
    { ...runSnapshot(), mcp: [connection("missing"), connection("broken"), connection("live")] },
  );
  assert.equal(values.mcp_live_access_token, "tok-live");
  assert.equal("mcp_missing_access_token" in values, false);
  assert.equal("mcp_broken_access_token" in values, false);
});

