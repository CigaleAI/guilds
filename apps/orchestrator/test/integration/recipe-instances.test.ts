import assert from "node:assert/strict";
import { after, test } from "node:test";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { getAgent, listAgents } from "../../src/db/agents.js";
import { insertInstance, listInstances, newInstanceId } from "../../src/db/instances.js";
import { NotesStore } from "../../src/notes/store.js";
import type { OrgLimits } from "../../src/policy/index.js";
import { recipeApply } from "../../src/recipes/apply.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { connectModelProvider, TEST_MODEL } from "../helpers/models.js";
import { limitedPolicy } from "../helpers/policy.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// Phase 5 of agent instances: a recipe carries how many instances each role's agent works from;
// apply creates them within the plan's allowance, and undoing it removes them with the agent.

const AUTH = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const dbName = uniqueDbName("agent_platform_recipe_instances");

after(async () => {
  await dropIsolatedDatabase(dbName);
});

test("a captured agent with two instances applies with two, refused while the plan allows one; undo removes them", { timeout: 60_000 }, async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const database = await connect(await createIsolatedDatabase(dbName));
  const notes = new NotesStore(tempDir("guilds-recipe-instances-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const db = database.pool;
  await connectModelProvider(db, "org_home", "openrouter");
  await connectModelProvider(db, "org_home", "deepinfra");
  const limits: Partial<OrgLimits> = { maxInstancesPerAgent: 1 };
  const policy = limitedPolicy(limits);
  const artifacts = artifactStore(db, templatesRoot());
  const scripts = agentScripts(db);
  const schedules = agentSchedules(db);
  const apply = recipeApply({ db, artifacts, notes, scripts, schedules, registry: null, policy });
  const app = await buildApp(database, { db, notes, artifacts, scripts, schedules, apply, policy });
  const call = (method: "GET" | "POST" | "DELETE", url: string, payload?: object) =>
    app.inject(
      payload === undefined
        ? { method, url, headers: AUTH }
        : { method, url, headers: { ...AUTH, "content-type": "application/json" }, payload },
    );
  try {
    const source = await call("POST", "/api/guilds", { name: "seats-source" });
    assert.equal(source.statusCode, 201, source.body);
    const sourceId = String(source.json().id);
    const agent = await call("POST", `/api/guilds/${sourceId}/agents`, {
      name: "worker",
      config: { model: TEST_MODEL, browser: false },
    });
    assert.equal(agent.statusCode, 201, agent.body);
    const primary = await getAgent(db, String(agent.json().id));
    assert.ok(primary);
    await insertInstance(
      db,
      { id: newInstanceId(), agentId: primary.id, ordinal: 2, machineId: primary.machine_id, machineSlot: primary.machine_slot + 3, state: "ready" },
      new Date(),
    );

    const captured = await call("POST", `/api/guilds/${sourceId}/recipes`, {});
    assert.equal(captured.statusCode, 201, captured.body);
    const recipeId = String(captured.json().id);
    const roles = (captured.json().body as { roles: Array<{ role: string; instances?: number }> }).roles;
    assert.deepEqual(roles.map((role) => [role.role, role.instances]), [["worker", 2]]);

    const refused = await call("POST", `/api/recipes/${recipeId}/validate`);
    assert.equal(refused.statusCode, 200, refused.body);
    const findings = refused.json().findings as Array<{ code: string; path: string; message: string }>;
    assert.deepEqual(
      findings.filter((item) => item.code === "capacity.instances").map((item) => [item.path, item.message]),
      [["roles.worker.instances", "role worker asks for 2 instances; the plan allows 1 per agent"]],
    );

    limits.maxInstancesPerAgent = 2;
    assert.equal((await call("POST", `/api/recipes/${recipeId}/validate`)).statusCode, 200);
    const published = await call("POST", `/api/recipes/${recipeId}/publish`);
    assert.equal(published.statusCode, 200, published.body);
    const applied = await call("POST", `/api/recipes/${recipeId}/apply`, {
      guild_name: "seats-target",
      names: [{ role: "worker", name: "worker-two" }],
    });
    assert.equal(applied.statusCode, 201, applied.body);
    const made = applied.json() as { id: string; guild_id: string };
    const [target] = await listAgents(db, made.guild_id);
    assert.ok(target);
    const instances = await listInstances(db, target.id);
    assert.deepEqual(
      instances.map((instance) => [instance.ordinal, instance.state, instance.machine_id]),
      [
        [1, "ready", target.machine_id],
        [2, "ready", target.machine_id],
      ],
    );
    assert.equal(new Set(instances.map((instance) => instance.machine_slot)).size, 2, "each instance has a slot of its own");

    const aborted = await call("POST", `/api/applies/${made.id}/abort`);
    assert.ok(aborted.statusCode < 300, aborted.body);
    assert.deepEqual(await listInstances(db, target.id), [], "aborting removes the agent and its instances");
  } finally {
    await app.close();
    await database.close();
  }
});

test("a machine one many-instance agent fills refuses a recipe before any write; an exact fit applies", { timeout: 60_000 }, async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const database = await connect(await createIsolatedDatabase(`${dbName}_slots`));
  const notes = new NotesStore(tempDir("guilds-recipe-slots-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const db = database.pool;
  await connectModelProvider(db, "org_home", "openrouter");
  await connectModelProvider(db, "org_home", "deepinfra");
  const limits: Partial<OrgLimits> = { maxInstancesPerAgent: 3, maxAgentsPerMachine: 5 };
  const policy = limitedPolicy(limits);
  const artifacts = artifactStore(db, templatesRoot());
  const scripts = agentScripts(db);
  const schedules = agentSchedules(db);
  const apply = recipeApply({ db, artifacts, notes, scripts, schedules, registry: null, policy });
  const app = await buildApp(database, { db, notes, artifacts, scripts, schedules, apply, policy });
  const call = (method: "GET" | "POST", url: string, payload?: object) =>
    app.inject(
      payload === undefined
        ? { method, url, headers: AUTH }
        : { method, url, headers: { ...AUTH, "content-type": "application/json" }, payload },
    );
  const guildCount = async () =>
    (await db.query<{ count: number }>(`SELECT COUNT(*)::int AS count FROM guilds`)).rows[0]!.count;
  const agentCount = async () =>
    (await db.query<{ count: number }>(`SELECT COUNT(*)::int AS count FROM agent_instances`)).rows[0]!.count;
  try {
    const source = await call("POST", "/api/guilds", { name: "slots-source" });
    assert.equal(source.statusCode, 201, source.body);
    const sourceId = String(source.json().id);
    const agent = await call("POST", `/api/guilds/${sourceId}/agents`, {
      name: "worker",
      config: { model: TEST_MODEL, browser: false },
    });
    assert.equal(agent.statusCode, 201, agent.body);
    const primary = await getAgent(db, String(agent.json().id));
    assert.ok(primary);
    for (const ordinal of [2, 3]) {
      await insertInstance(
        db,
        { id: newInstanceId(), agentId: primary.id, ordinal, machineId: primary.machine_id, machineSlot: primary.machine_slot + ordinal, state: "ready" },
        new Date(),
      );
    }
    // One agent, three instances: three of the machine's five slots are taken; the recipe needs three more.
    const captured = await call("POST", `/api/guilds/${sourceId}/recipes`, {});
    assert.equal(captured.statusCode, 201, captured.body);
    const recipeId = String(captured.json().id);
    assert.equal((await call("POST", `/api/recipes/${recipeId}/publish`)).statusCode, 200);

    const preview = await call("POST", `/api/recipes/${recipeId}/preview`, {});
    assert.equal(preview.statusCode, 200, preview.body);
    const machine = (preview.json().machines as Array<{ id: string; agents: number; slots: number }>).find(
      (item) => item.id === primary.machine_id,
    );
    assert.deepEqual(machine && [machine.agents, machine.slots], [1, 3], "the preview reports slots, not agents");
    const listed = await call("GET", "/api/orgs/org_home/machines");
    assert.equal(listed.statusCode, 200, listed.body);
    const listedMachine = (listed.json() as Array<{ id: string; agents: Array<{ id: string; slots: number[] }>; hidden_slots: number }>).find(
      (item) => item.id === primary.machine_id,
    );
    assert.deepEqual(
      listedMachine?.agents.map((item) => [item.id, item.slots.length]),
      [[primary.id, 3]],
      "the machine listing gives each agent its slots",
    );
    assert.equal(listedMachine?.hidden_slots, 0);
    const before = [await guildCount(), await agentCount()];
    const refused = await call("POST", `/api/recipes/${recipeId}/apply`, {
      guild_name: "slots-target",
      names: [{ role: "worker", name: "worker-two" }],
    });
    assert.ok(refused.statusCode >= 400, refused.body);
    assert.match(refused.body, /2 free slots; the recipe needs 3/);
    assert.deepEqual([await guildCount(), await agentCount()], before, "nothing is written");

    limits.maxAgentsPerMachine = 6;
    const applied = await call("POST", `/api/recipes/${recipeId}/apply`, {
      guild_name: "slots-target",
      names: [{ role: "worker", name: "worker-two" }],
    });
    assert.equal(applied.statusCode, 201, applied.body);
    assert.equal(await agentCount(), 6, "three free slots take three instances exactly");
  } finally {
    await app.close();
    await database.close();
  }
});
