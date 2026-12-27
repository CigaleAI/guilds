import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { generationLive } from "../../src/generation/completion.js";
import { withRemainingToolCalls } from "../../src/toolbox/index.js";
import { launcherCommand } from "../../src/scripts/materialise.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import {
  FakeCommands,
  FakeDB,
  FakeSandboxes,
  fakeStream,
  liveSecret,
  makeLoop,
  seededLoop,
} from "../helpers/generation.js";
import { MemoryMcpDatabase } from "../helpers/mcp-database.js";
import { connectionRow, serverRow } from "../helpers/servers.js";
import type { McpConnectionRow } from "../../src/db/mcp.js";
import { McpPool, type RemoteCall } from "../../src/mcp/pool.js";
import { HOME, restoreBindings, scriptOperator } from "../helpers/generation-suite.js";

const live = generationLive;

after(restoreBindings);

/** A pool whose database holds the connected Notion login `conn_u`, answering each remote call with `answer`. */
function notionPool(answer: (connection: McpConnectionRow, call: RemoteCall) => Promise<string>): McpPool {
  const database = new MemoryMcpDatabase();
  database.connections = [connectionRow({ id: "conn_u", mcp_server_id: "mcp_notion" })];
  database.servers = [serverRow("notion", { id: "mcp_notion" })];
  const pool = new McpPool(database);
  pool.call = async (connection, _server, call) => answer(connection, call);
  return pool;
}

describe("generation connections", { concurrency: 1 }, () => {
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
});
