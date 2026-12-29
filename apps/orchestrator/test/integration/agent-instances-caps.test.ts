import assert from "node:assert/strict";
import { after, test } from "node:test";
import { limitedPolicy } from "../helpers/policy.js";
import { buildApp } from "../../src/app.js";
import { decodeMasterKey } from "../../src/config/index.js";
import { countOrgAgents, countOrgBrowserAgents, countOrgSubscriptionAgents } from "../../src/db/orgs.js";
import { connect } from "../../src/seed/connect.js";
import { generationLoop, LOOP_TIMINGS } from "../../src/generation/index.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { NotesStore } from "../../src/notes/store.js";
import type { OrgLimits } from "../../src/policy/index.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { HEX_MASTER_KEY, testEnv } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { ExportSandboxes } from "../helpers/live.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const AUTH = {
  "X-Guilds-User": "user_operator",
  "X-Guilds-Org": "org_home",
};
const JSON_AUTH = { ...AUTH, "content-type": "application/json" };

const dbName = uniqueDbName("agent_platform_instance_caps");

after(async () => {
  await dropIsolatedDatabase(dbName);
});

// The organisation's caps on agents count instances: an instance added to an agent takes what a
// new agent takes, and gives it back when it is removed.

test("the organisation's agent caps count instances, an added one as a new agent", { timeout: 60_000 }, async () => {
  const databaseUrl = await createIsolatedDatabase(dbName);
  const env = testEnv(databaseUrl);
  Object.assign(process.env, env);
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const database = await connect(databaseUrl);
  const notes = new NotesStore(env.NOTES_ROOT ?? "", templatesRoot());
  await notes.ensureSystemPrompt();
  const db = database.pool;
  await connectModelProvider(db, "org_home", "deepinfra");
  const artifacts = artifactStore(database.pool, notes.templates);
  const sandboxes = new ExportSandboxes(env.WORKSPACE_ROOT ?? "");
  const limits: Partial<OrgLimits> = { source: "plan", maxInstancesPerAgent: 8 };
  const policy = limitedPolicy(limits);
  const generation = generationLoop(
    db,
    {
      policy,
      notes,
      workspaceRoot: env.WORKSPACE_ROOT ?? "",
      harnessMcpUrl: "http://127.0.0.1:8090",
      sandboxes,
      mcp: mcpPool(db),
      artifacts,
    },
    { ...LOOP_TIMINGS, idleTimeoutMs: 5 * 60 * 1000 },
  );
  const app = await buildApp(database, {
    db,
    notes,
    artifacts,
    scripts: agentScripts(db),
    schedules: agentSchedules(db),
    masterKey: decodeMasterKey(HEX_MASTER_KEY),
    mcp: mcpPool(db),
    generation,
    policy,
  });
  try {
    const before = await countOrgAgents(db, "org_home");
    const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: JSON_AUTH, payload: { name: "caps" } });
    assert.equal(guild.statusCode, 201, guild.body);
    const guildId = String(guild.json().id);
    const create = (name: string, browser = false) =>
      app.inject({
        method: "POST",
        url: `/api/guilds/${guildId}/agents`,
        headers: JSON_AUTH,
        payload: { name, config: { model: TEST_MODEL, browser } },
      });
    const add = (agentId: string, ordinal: number) =>
      app.inject({ method: "POST", url: `/api/agents/${agentId}/instances`, headers: JSON_AUTH, payload: { ordinal } });
    const remaining = async () =>
      (await app.inject({ method: "GET", url: "/api/builder/capabilities", headers: AUTH })).json().remaining;

    const first = await create("caps-one");
    assert.equal(first.statusCode, 201, first.body);
    const agentId = String(first.json().id);
    const second = await add(agentId, 2);
    assert.equal(second.statusCode, 201, second.body);
    assert.equal(await countOrgAgents(db, "org_home"), before + 2, "an agent with two instances counts twice");
    assert.equal(await countOrgBrowserAgents(db, "org_home"), 0);
    assert.equal(await countOrgSubscriptionAgents(db, "org_home"), 0);

    // At the cap neither an instance nor an agent is added.
    limits.maxAgents = before + 2;
    assert.equal((await remaining()).agents, 0);
    const refusedInstance = await add(agentId, 3);
    assert.equal(refusedInstance.statusCode, 409, refusedInstance.body);
    assert.deepEqual(refusedInstance.json(), { detail: "plan limit reached: agents" });
    const refusedAgent = await create("caps-two");
    assert.equal(refusedAgent.statusCode, 409, refusedAgent.body);
    assert.deepEqual(refusedAgent.json(), { detail: "plan limit reached: agents" });

    // A removed instance gives its place back, to an agent or to an instance.
    const removed = await app.inject({ method: "DELETE", url: `/api/agents/${agentId}/instances/${second.json().id}`, headers: AUTH });
    assert.equal(removed.statusCode, 204, removed.body);
    assert.equal((await remaining()).agents, 1);
    const again = await add(agentId, 2);
    assert.equal(again.statusCode, 201, again.body);

    // Switching Browser on takes one browser agent for each instance of the agent.
    limits.maxAgents = null;
    limits.maxBrowserAgents = 1;
    const config = first.json().config;
    const reconfigure = (browser: boolean) =>
      app.inject({ method: "PUT", url: `/api/agents/${agentId}/config`, headers: JSON_AUTH, payload: { config: { ...config, browser } } });
    const refusedBrowser = await reconfigure(true);
    assert.equal(refusedBrowser.statusCode, 409, refusedBrowser.body);
    assert.deepEqual(refusedBrowser.json(), { detail: "plan limit reached: browser-enabled agents" });
    limits.maxBrowserAgents = 2;
    const browsing = await reconfigure(true);
    assert.equal(browsing.statusCode, 200, browsing.body);
    assert.equal(await countOrgBrowserAgents(db, "org_home"), 2);
    assert.equal((await remaining()).browser_agents, 0);

    // An instance of a browser agent takes a browser agent; a new browser agent is refused as it is.
    const refusedBrowserInstance = await add(agentId, 3);
    assert.equal(refusedBrowserInstance.statusCode, 409, refusedBrowserInstance.body);
    assert.deepEqual(refusedBrowserInstance.json(), { detail: "plan limit reached: browser-enabled agents" });
    const refusedBrowserAgent = await create("caps-browser", true);
    assert.equal(refusedBrowserAgent.statusCode, 409, refusedBrowserAgent.body);
    const plain = await create("caps-plain");
    assert.equal(plain.statusCode, 201, plain.body);
  } finally {
    await app.close();
    await generation.close();
    await database.close();
  }
});
