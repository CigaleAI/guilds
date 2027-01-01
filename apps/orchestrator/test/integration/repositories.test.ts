import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { writeAgentPrompt } from "../../src/artifacts/prompt.js";
import type { Database } from "../../src/db/client.js";
import { connect } from "../../src/seed/connect.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { newId } from "../../src/lib/ids.js";
import { changesAt } from "../helpers/artifacts.js";
import { operatorActor } from "../../src/artifacts/actors.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { insertUser } from "../../src/db/users.js";
import { listUsersInSeedOrder } from "../../src/users/directory.js";
import { getMembership, listOrgsForUser } from "../../src/db/orgs.js";
import { insertGuild } from "../../src/db/guilds.js";
import { addTestAgent } from "../helpers/agents.js";
import { createRun, insertMessage, nextSeq } from "../../src/db/runs.js";
import { getOrgMonthlyUsage, getUsage, utcMonth } from "../../src/db/usage.js";
import { agentConfig, runSnapshot } from "../helpers/generation.js";
import { getAgent } from "../../src/db/agents.js";
import { BrowseService } from "../../src/browse/service.js";
import { setInstanceKeys } from "../../src/instance/integrations.js";
import { createToolHooks } from "../../src/toolbox/types.js";
import { invokeTool } from "../../src/toolbox/index.js";
import { costLine, FakeFastbrowse, runResult } from "../helpers/browse.js";
import { clearInstanceKeys, storeKeys } from "../helpers/env.js";
import { fakeToolEvents, toolFixture } from "../helpers/toolbox.js";

const dbName = uniqueDbName("agent_platform_r2");
let database: Database;

before(async () => {
  const databaseUrl = await createIsolatedDatabase(dbName);
  database = await connect(databaseUrl);
});

after(async () => {
  await database.close();
  await dropIsolatedDatabase(dbName);
});

describe("repositories", { concurrency: 1 }, () => {
  test("insert_user creates a personal org and list_users keeps seed order", async () => {
    const db = database.pool;
    const users = await listUsersInSeedOrder(db);
    assert.equal(users[0]?.id, "user_operator");
    assert.equal(users[0]?.name, "operator");
    const created = await insertUser(db, { userId: newId("user"), name: "other" }, new Date());
    assert.equal(created.name, "other");
    const listed = await listUsersInSeedOrder(db);
    assert.deepEqual(
      listed.map((row) => row.name),
      ["operator", "other"],
    );
    const orgs = await listOrgsForUser(db, String(created.id));
    assert.equal(orgs.length, 1);
    assert.equal(orgs[0]?.slug, "other");
    assert.equal(orgs[0]?.role, "owner");
    const home = await getMembership(db, "org_home", "user_operator");
    assert.ok(home);
    assert.equal(home.slug, "home");
  });

  test("script catalog persists through the repository", async () => {
    const db = database.pool;
    await insertGuild(db,
      { guildId: "guild_scripts", name: "scripts-guild", orgId: "org_home", about: "" },
      new Date(),
    );
    await addTestAgent(db, "org_home",
      {
        agentId: "a_scripts",
        guildId: "guild_scripts",
        name: "scripter",
        config: agentConfig({
          model: "openrouter/openai/gpt-5.6-luna",
          temperature: 1,
          max_tokens: 8192,
          max_steps: 30,
          max_tool_calls: 50,
          max_input_tokens: 100000,
          browser: false,
        }),
      },
      new Date(),
    );
    const scripts = agentScripts(db);
    const actor = operatorActor({
      orgId: "org_home",
      actorId: "user_operator",
      actorName: "operator",
      guildId: "guild_scripts",
      agentId: "a_scripts",
    });
    await scripts.create(actor, "a_scripts", "send_usdc", "Sign and send USDC", "print('ok')\n");
    const row = await scripts.get("a_scripts", "send_usdc");
    assert.equal(row.source, "print('ok')\n");
    assert.equal((await scripts.listForAgent("a_scripts")).length, 1);
    const scriptChanges = await changesAt(
      database.pool,
      "org_home",
      "org/org_home/agents/a_scripts/scripts/send_usdc",
    );
    assert.equal(scriptChanges[0]?.operation, "create");
    assert.deepEqual(scriptChanges[0]?.actor, {
      type: "user",
      id: "user_operator",
      name: "operator",
    });

    await writeAgentPrompt(db, actor, "a_scripts", { content: "Updated prompt" });
    const promptChanges = await changesAt(
      database.pool,
      "org_home",
      "org/org_home/agents/a_scripts/prompt.md",
    );
    assert.equal(promptChanges[0]?.operation, "update");
    assert.equal((promptChanges[0]?.actor as Record<string, unknown>).id, "user_operator");
  });

  test("insertMessage with assistant usage increments counters", async () => {
    const db = database.pool;
    const now = new Date("2026-09-15T12:00:00.000Z");
    await insertGuild(db,
      { guildId: "guild_usage", name: "usage-guild", orgId: "org_home", about: "" },
      now,
    );
    await addTestAgent(db, "org_home",
      {
        agentId: "a_usage",
        guildId: "guild_usage",
        name: "counter",
        config: agentConfig({
          model: "openrouter/openai/gpt-5.6-luna",
          temperature: 1,
          max_tokens: 8192,
          max_steps: 30,
          max_tool_calls: 50,
          max_input_tokens: 100000,
          browser: false,
        }),
      },
      now,
    );
    await createRun(db,
      {
        runId: "r_usage",
        agentId: "a_usage",
        instanceId: primaryInstanceId("a_usage"),
        configSnapshot: runSnapshot(),
        systemContent: "sys",
        promptContent: "prompt",
        userContent: null,
        systemPromptHash: "s",
        agentPromptHash: "t",
        memoryPromptHash: "m",
      },
      now,
    );
    const seq = await nextSeq(db, "r_usage");
    await insertMessage(db,
      {
        runId: "r_usage",
        seq,
        payload: { role: "assistant", content: "hello" },
        metadata: {
          usage: { input_tokens: 10, output_tokens: 4, cache_read_tokens: 2 },
          cost_usd: 0.001,
        },
      },
      now,
    );
    const agentUsage = await getUsage(db, "agent", "a_usage");
    const guildUsage = await getUsage(db, "guild", "guild_usage");
    const orgUsage = await getUsage(db, "org", "org_home");
    const globalUsage = await getUsage(db, "global", "");
    for (const row of [agentUsage, guildUsage, orgUsage, globalUsage]) {
      assert.ok(row);
      assert.equal(Number(row.input_tokens), 10);
      assert.equal(Number(row.output_tokens), 4);
      assert.equal(Number(row.cache_read_tokens), 2);
      assert.equal(Number(row.cost_usd), 0.001);
      assert.equal(Number(row.calls), 1);
    }
    await insertMessage(db,
      {
        runId: "r_usage",
        seq: seq + 1,
        payload: { role: "tool", tool_call_id: "c1", content: "ok" },
        metadata: { tool_name: "note_read" },
      },
      now,
    );
    const afterTool = await getUsage(db, "agent", "a_usage");
    assert.equal(Number(afterTool?.calls), 1);
    await insertMessage(db,
      {
        runId: "r_usage",
        seq: seq + 2,
        payload: { role: "assistant", content: "again" },
        metadata: {
          usage: { input_tokens: 1, output_tokens: 2, cache_read_tokens: 0 },
          cost_usd: 0.0005,
        },
      },
      now,
    );
    const stacked = await getUsage(db, "agent", "a_usage");
    assert.equal(Number(stacked?.input_tokens), 11);
    assert.equal(Number(stacked?.output_tokens), 6);
    assert.equal(Number(stacked?.cache_read_tokens), 2);
    assert.equal(Number(stacked?.calls), 2);
    const costs = await database.pool.query(
      `SELECT seq, cost_usd FROM messages WHERE run_id = $1 ORDER BY seq`,
      ["r_usage"],
    );
    assert.deepEqual(
      costs.rows.map((row) => ({
        seq: Number(row.seq),
        cost: row.cost_usd === null ? null : Number(row.cost_usd),
      })),
      [
        { seq: 0, cost: null },
        { seq: 1, cost: 0.001 },
        { seq: 2, cost: null },
        { seq: 3, cost: 0.0005 },
      ],
    );
  });

  test("insertMessage with a browse result counts browser usage apart from model calls", async () => {
    const db = database.pool;
    const now = new Date("2026-09-15T13:00:00.000Z");
    await addTestAgent(db, "org_home",
      {
        agentId: "a_browse",
        guildId: "guild_usage",
        name: "browser",
        config: agentConfig({ model: "openrouter/openai/gpt-5.6-luna" }),
      },
      now,
    );
    await createRun(db,
      {
        runId: "r_browse",
        agentId: "a_browse",
        instanceId: primaryInstanceId("a_browse"),
        configSnapshot: runSnapshot(),
        systemContent: "sys",
        promptContent: "prompt",
        userContent: null,
        systemPromptHash: "s",
        agentPromptHash: "t",
        memoryPromptHash: "m",
      },
      now,
    );
    const orgBefore = await getUsage(db, "org", "org_home");
    const monthBefore = await getOrgMonthlyUsage(db, "org_home", utcMonth(now));
    const seq = await nextSeq(db, "r_browse");
    await insertMessage(db,
      {
        runId: "r_browse",
        seq,
        payload: { role: "tool", tool_call_id: "c_browse", content: "done" },
        metadata: {
          tool_name: "browse",
          browser_usage: {
            model: "browser-model",
            jev_input_tokens: 100,
            jev_output_tokens: 20,
            jev_cost_usd: 0.01,
            llm_input_tokens: 300,
            llm_output_tokens: 40,
            llm_cost_usd: 0.002,
            cost_usd: 0.012,
          },
        },
      },
      now,
    );
    const agent = await getUsage(db, "agent", "a_browse");
    assert.ok(agent);
    assert.equal(Number(agent.input_tokens), 0);
    assert.equal(Number(agent.calls), 0);
    assert.equal(Number(agent.cost_usd), 0.012);
    assert.equal(Number(agent.browser_input_tokens), 400);
    assert.equal(Number(agent.browser_output_tokens), 60);
    assert.equal(Number(agent.browser_cost_usd), 0.012);
    assert.equal(Number(agent.browser_calls), 1);
    const org = await getUsage(db, "org", "org_home");
    assert.equal(Number(org?.calls), Number(orgBefore?.calls ?? 0));
    assert.equal(Number(org?.browser_calls), Number(orgBefore?.browser_calls ?? 0) + 1);
    assert.equal(
      Number(org?.cost_usd).toFixed(8),
      (Number(orgBefore?.cost_usd ?? 0) + 0.012).toFixed(8),
    );
    const month = await getOrgMonthlyUsage(db, "org_home", utcMonth(now));
    assert.equal(Number(month?.calls), Number(monthBefore?.calls ?? 0));
    assert.equal(Number(month?.browser_calls), Number(monthBefore?.browser_calls ?? 0) + 1);
    assert.equal(
      Number(month?.browser_cost_usd).toFixed(8),
      (Number(monthBefore?.browser_cost_usd ?? 0) + 0.012).toFixed(8),
    );
    const cost = await db.query<{ cost_usd: string | null }>(
      `SELECT cost_usd FROM messages WHERE run_id = $1 AND seq = $2`,
      ["r_browse", seq],
    );
    assert.equal(Number(cost.rows[0]?.cost_usd), 0.012);
  });

  test("a browse call's committed result carries its browser usage into the usage counters", async () => {
    const db = database.pool;
    const now = new Date("2026-09-16T10:00:00.000Z");
    setInstanceKeys(storeKeys({ "system-one": { api_key: "ts-key" } }));
    try {
      await addTestAgent(db, "org_home",
        {
          agentId: "a_browse_tool",
          guildId: "guild_usage",
          name: "browse-tool",
          config: agentConfig({ browser: true, browser_optimized: true, browser_model: "openai/gpt-5" }),
        },
        now,
      );
      await createRun(db,
        {
          runId: "r_browse_tool",
          agentId: "a_browse_tool",
          instanceId: primaryInstanceId("a_browse_tool"),
          configSnapshot: runSnapshot(),
          systemContent: "sys",
          promptContent: "prompt",
          userContent: null,
          systemPromptHash: "s",
          agentPromptHash: "t",
          memoryPromptHash: "m",
        },
        now,
      );
      const fastbrowse = new FakeFastbrowse(async () =>
        runResult({
          status: "complete",
          answer: "done",
          cost: {
            lines: [
              costLine({ component: "jev", dollars: 0.004, input_tokens: 120, output_tokens: 3 }),
              costLine({ component: "llm", dollars: 0.006, input_tokens: 800, output_tokens: 50 }),
            ],
          },
        }),
      );
      const browse = new BrowseService({
        db: { getAgent: (agentId) => getAgent(db, agentId) },
        credentials: { modelCredentials: async () => ({ apiKey: "openai-key" }) },
        events: fakeToolEvents(),
        fastbrowse,
      });
      const { services, run } = toolFixture({
        run_id: "r_browse_tool",
        agent_id: "a_browse_tool",
        guild_id: "guild_usage",
        sandbox: null,
        secrets: {},
        browse,
      });
      const hooks = createToolHooks({ cdp_target: async () => ["http://127.0.0.1:9", {}] });
      const [payload, metadata] = await invokeTool(services, run, hooks, {
        id: "c_browse_tool",
        type: "function",
        function: { name: "browse", arguments: JSON.stringify({ task: "find it" }) },
      });
      assert.equal(payload.content, "Status: complete\nAnswer:\ndone");
      await insertMessage(db, { runId: "r_browse_tool", seq: await nextSeq(db, "r_browse_tool"), payload, metadata }, now);
      const agent = await getUsage(db, "agent", "a_browse_tool");
      assert.ok(agent);
      assert.equal(Number(agent.calls), 0);
      assert.equal(Number(agent.browser_calls), 1);
      assert.equal(Number(agent.browser_input_tokens), 920);
      assert.equal(Number(agent.browser_output_tokens), 53);
      assert.equal(Number(agent.browser_cost_usd).toFixed(8), "0.01000000");
      assert.equal(Number(agent.cost_usd).toFixed(8), "0.01000000");
    } finally {
      clearInstanceKeys();
    }
  });
});
