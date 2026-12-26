import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { limitedPolicy } from "../helpers/policy.js";
import { buildApp } from "../../src/app.js";
import { decodeMasterKey } from "../../src/config/index.js";
import { connect } from "../../src/seed/connect.js";
import { generationLoop, LOOP_TIMINGS } from "../../src/generation/index.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { HEX_MASTER_KEY, testEnv } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { ExportSandboxes } from "../helpers/live.js";
import { insertUser } from "../../src/db/users.js";
import { insertMember } from "../../src/db/orgs.js";
import { INSTANCE_CHANGE_LIMIT } from "../../src/http/rate-limit.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const AUTH = {
  "X-Guilds-User": "user_operator",
  "X-Guilds-Org": "org_home",
};
const JSON_AUTH = { ...AUTH, "content-type": "application/json" };

const dbName = uniqueDbName("agent_platform_instance_rate_limit");

after(async () => {
  await dropIsolatedDatabase(dbName);
});


// Changes to an agent's instances are limited per caller: a refused change reaches no handler, one
// caller's limit leaves another's alone, and the window's end lifts it.

test(
  "instance changes past the limit answer 429 with no effect, per caller, until the window ends",
  { timeout: 60_000 },
  async () => {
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
    const policy = limitedPolicy({ maxInstancesPerAgent: 3 });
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
      const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: JSON_AUTH, payload: { name: "limits" } });
      assert.equal(guild.statusCode, 201, guild.body);
      const created = await app.inject({
        method: "POST",
        url: `/api/guilds/${String(guild.json().id)}/agents`,
        headers: JSON_AUTH,
        payload: { name: "limited-one", config: { model: TEST_MODEL, browser: false } },
      });
      assert.equal(created.statusCode, 201, created.body);
      const agentId = String(created.json().id);
      const other = await insertUser(db, { userId: "user_limit_other", name: "other", image: null, email: "limit-other@example.com" }, new Date());
      await insertMember(db, { org_id: "org_home", user_id: String(other.id), role: "admin" }, new Date());
      const OTHER = { "X-Guilds-User": String(other.id), "X-Guilds-Org": "org_home" };
      const instanceCount = async () =>
        Number((await db.query("SELECT count(*) AS n FROM agent_instances WHERE agent_id = $1", [agentId])).rows[0].n);
      const add = (headers: Record<string, string>, ordinal = 2) =>
        app.inject({ method: "POST", url: `/api/agents/${agentId}/instances`, headers, payload: { ordinal } });
      const remove = (headers: Record<string, string>, instanceId: string) =>
        app.inject({ method: "DELETE", url: `/api/agents/${agentId}/instances/${instanceId}`, headers });
      const copy = (headers: Record<string, string>) =>
        app.inject({
          method: "POST",
          url: `/api/agents/${agentId}/instances/inst_missing/logins`,
          headers,
          payload: { source_instance_id: agentId, browser: true },
        });

      mock.timers.enable({ apis: ["Date"], now: Date.now() });
      try {
        for (let i = 0; i < INSTANCE_CHANGE_LIMIT.max; i += 1) {
          const missing = await remove(AUTH, "inst_missing");
          assert.equal(missing.statusCode, 404, missing.body);
        }
        const before = await instanceCount();
        const refusedRemove = await remove(AUTH, "inst_missing");
        assert.equal(refusedRemove.statusCode, 429, refusedRemove.body);
        assert.match(String(refusedRemove.json().detail), /retry in 60s/);
        assert.equal(refusedRemove.headers["retry-after"], "60");

        // Each route keeps its own bucket: fill the add route with refused adds, then a valid one is refused too.
        const firstAdd = await add(JSON_AUTH);
        assert.equal(firstAdd.statusCode, 201, firstAdd.body);
        const second = String(firstAdd.json().id);
        for (let i = 1; i < INSTANCE_CHANGE_LIMIT.max; i += 1) {
          const taken = await add(JSON_AUTH);
          assert.equal(taken.statusCode, 409, taken.body);
        }
        const refusedAdd = await add(JSON_AUTH);
        assert.equal(refusedAdd.statusCode, 429, refusedAdd.body);
        assert.equal(await instanceCount(), before + 1, "a refused add creates nothing");
        const refusedRealRemove = await remove(AUTH, second);
        assert.equal(refusedRealRemove.statusCode, 429, refusedRealRemove.body);
        assert.equal(await instanceCount(), before + 1, "a refused remove leaves the instance");

        // Another caller is not limited by the first one's requests.
        const otherRemove = await remove(OTHER, "inst_missing");
        assert.equal(otherRemove.statusCode, 404, otherRemove.body);
        const otherAdd = await add({ ...OTHER, "content-type": "application/json" }, 3);
        assert.equal(otherAdd.statusCode, 201, otherAdd.body);
        const third = String(otherAdd.json().id);
        assert.equal((await remove(OTHER, third)).statusCode, 204, "another caller still changes instances");

        for (let i = 0; i < INSTANCE_CHANGE_LIMIT.max; i += 1) {
          assert.notEqual((await copy(JSON_AUTH)).statusCode, 429);
        }
        assert.equal((await copy(JSON_AUTH)).statusCode, 429, "copying logins is limited as well");

        mock.timers.tick(INSTANCE_CHANGE_LIMIT.timeWindowMs - 1_000);
        assert.equal((await remove(AUTH, second)).statusCode, 429, "the limit holds until the window ends");
        assert.equal(await instanceCount(), before + 1);
        mock.timers.tick(1_000);
        const removed = await remove(AUTH, second);
        assert.equal(removed.statusCode, 204, removed.body);
        assert.equal(await instanceCount(), before, "after the cooldown the same change goes through");
      } finally {
        mock.timers.reset();
      }
    } finally {
      for (const id of [...generation.machines.idle.keys()]) {
        generation.machines.cancelIdle(id);
      }
      await app.close();
      await generation.close();
      await database.close();
    }
  },
);
