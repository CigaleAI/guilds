import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { listAgents } from "../../src/db/agents.js";
import { assignMachine } from "../../src/machines/placement.js";
import type { ExecutionTargets } from "../../src/policy/targets.js";
import { NotesStore } from "../../src/notes/store.js";
import { OPEN_POLICY, PolicyError } from "../../src/policy/index.js";
import { recipeApply } from "../../src/recipes/apply.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const headers = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };

test("execution targets partition placement and commit with their resources", async (t) => {
  const name = uniqueDbName("placement");
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const database = await connect(await createIsolatedDatabase(name));
  const db = database.pool;
  t.after(async () => {
    await database.close();
    await dropIsolatedDatabase(name);
  });
  await db.query("CREATE TABLE test_placements (resource text PRIMARY KEY, target text NOT NULL)");
  let refuseWrite = false;
  const targets: ExecutionTargets = {
    async resolve(client, scope, mode) {
      if (mode === "write") {
        assert.ok("release" in client);
        if (refuseWrite) return null;
      }
      if (scope.requested === "foreign") return { orgId: "other", id: "foreign", machineIds: [] };
      const resource = scope.guildId ?? scope.machineId;
      const bound = resource
        ? (await client.query("SELECT target FROM test_placements WHERE resource = $1", [resource])).rows[0]?.target
        : null;
      const id = bound ?? scope.requested;
      if (!id || !["east", "west", "offline"].includes(id)) return null;
      const rows = await client.query("SELECT resource FROM test_placements WHERE target = $1", [id]);
      return { id, orgId: scope.orgId, machineIds: rows.rows.map((row) => row.resource) };
    },
    async bind(client, target, resource) {
      await client.query("INSERT INTO test_placements VALUES ($1, $2)", [resource.id, target.id]);
      if (target.id === "offline") throw new PolicyError(409, "target unavailable");
    },
  };
  const notes = new NotesStore(tempDir("guilds-placement-"), templatesRoot());
  await notes.ensureSystemPrompt();
  await connectModelProvider(db, "org_home", "deepinfra");
  const services = {
    db, notes, artifacts: artifactStore(db, templatesRoot()), scripts: agentScripts(db),
    schedules: agentSchedules(db), policy: { ...OPEN_POLICY, targets },
  };
  const app = await buildApp(database, { ...services, apply: recipeApply({ ...services, registry: null }) });
  t.after(() => app.close());
  const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers, payload });
  const machines = "/api/orgs/org_home/machines";
  const guilds = "/api/guilds";
  for (const url of [machines, guilds]) {
    const missing = await post(url, { name: "unplaced" });
    assert.equal(missing.statusCode, 409, missing.body);
    const foreign = await post(url, { name: "unplaced", execution_target: "foreign" });
    assert.equal(foreign.statusCode, 409, foreign.body);
    const failed = await post(url, { name: "unplaced", execution_target: "offline" });
    assert.equal(failed.statusCode, 409, failed.body);
  }
  assert.equal((await db.query("SELECT FROM test_placements")).rowCount, 0);
  assert.equal((await db.query("SELECT FROM machines WHERE name = 'unplaced'")).rowCount, 0);
  assert.equal((await db.query("SELECT FROM guilds WHERE name = 'unplaced'")).rowCount, 0);
  const east = await post(machines, { name: "east", execution_target: "east" });
  const west = await post(machines, { name: "west", execution_target: "west" });
  const guild = await post(guilds, { name: "writers", execution_target: "east" });
  for (const response of [east, west, guild]) assert.equal(response.statusCode, 201, response.body);
  const guildId = guild.json().id;
  const agents = `${guilds}/${guildId}/agents`;
  const body = { name: "writer", config: { model: TEST_MODEL } };
  const wrong = await post(agents, { ...body, machine_id: west.json().id });
  assert.equal(wrong.statusCode, 409, wrong.body);
  refuseWrite = true;
  const stale = await post(agents, body);
  assert.equal(stale.statusCode, 409, stale.body);
  assert.deepEqual(await listAgents(db, guildId), []);
  refuseWrite = false;
  const created = await post(agents, body);
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().machine_id, east.json().id);
  const agentId = created.json().id;
  for (const field of ["machine", "config"]) {
    const response = await app.inject({
      method: "PUT", url: `/api/agents/${agentId}/${field}`, headers,
      payload: { machine_id: west.json().id, ...(field === "config" ? { config: created.json().config } : {}) },
    });
    assert.equal(response.statusCode, 409, response.body);
  }
  await assert.rejects(assignMachine(db, agentId, west.json().id, { targets }), PolicyError);
  assert.equal((await listAgents(db, guildId))[0]?.machine_id, east.json().id);

  const second = await post(machines, { name: "east-two", execution_target: "east" });
  assert.equal(second.statusCode, 201, second.body);
  const ambiguous = await post(agents, { ...body, name: "uncertain" });
  assert.equal(ambiguous.statusCode, 422, ambiguous.body);
  const destination = second.json().id;
  await assert.rejects(assignMachine(db, agentId, destination, { targets, executionTarget: "west" }), PolicyError);
  await assignMachine(db, agentId, destination, { targets, executionTarget: "east" });
  assert.equal((await listAgents(db, guildId))[0]?.machine_id, destination);
  await assignMachine(db, agentId, east.json().id, { targets });
  await db.query("DELETE FROM test_placements WHERE resource = $1", [destination]);

  const captured = await post(`${guilds}/${guildId}/recipes`, {});
  assert.equal(captured.statusCode, 201, captured.body);
  const imported = await post("/api/recipes/import", { recipe: captured.json().body });
  assert.equal(imported.statusCode, 201, imported.body);
  const recipe = `/api/recipes/${imported.json().id}`;
  for (const action of ["validate", "publish"]) {
    const response = await post(`${recipe}/${action}`, {});
    assert.equal(response.statusCode, 200, response.body);
  }
  const choices = { guild_name: "copies", execution_target: "east", names: [{ role: "writer", name: "copy" }] };
  const preview = await post(`${recipe}/preview`, choices);
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.json().execution_target, "east");
  assert.equal(preview.json().machine_id, east.json().id);
  assert.equal(preview.json().machines.length, 1);
  const refused = await post(`${recipe}/apply`, { ...choices, machine_id: west.json().id });
  assert.equal(refused.statusCode, 409, refused.body);
  assert.equal((await db.query("SELECT FROM guilds WHERE name = 'copies'")).rowCount, 0);
  const empty = await post(guilds, { name: "empty", execution_target: "west" });
  assert.equal(empty.statusCode, 201, empty.body);
  const mismatch = await post(`${recipe}/preview`, { ...choices, guild_id: empty.json().id });
  assert.equal(mismatch.statusCode, 409, mismatch.body);
  refuseWrite = true;
  const revoked = await post(`${recipe}/apply`, choices);
  assert.equal(revoked.statusCode, 409, revoked.body);
  assert.equal((await db.query("SELECT FROM guilds WHERE name = 'copies'")).rowCount, 0);
  refuseWrite = false;
  const applied = await post(`${recipe}/apply`, choices);
  assert.equal(applied.statusCode, 201, applied.body);
  assert.equal((await listAgents(db, applied.json().guild_id))[0]?.machine_id, east.json().id);
});
