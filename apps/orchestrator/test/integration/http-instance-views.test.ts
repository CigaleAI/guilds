import assert from "node:assert/strict";
import { once } from "node:events";
import { after, test } from "node:test";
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
import { ExportSandboxes, openWs, startSandboxUpstream, wsRecv } from "../helpers/live.js";
import type { AgentSeat } from "../../src/sandbox/index.js";
import { INSTANCE_REMOVED_CLOSE_CODE } from "../../src/http/sandbox-routes.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const AUTH = {
  "X-Guilds-User": "user_operator",
  "X-Guilds-Org": "org_home",
};
const JSON_AUTH = { ...AUTH, "content-type": "application/json" };

const dbName = uniqueDbName("agent_platform_instance_views");

after(async () => {
  await dropIsolatedDatabase(dbName);
});


// Phase 4 of agent instances: an instance's terminal and browser are addressed by its id, stay on
// it, and end when it is removed; a view left open never reaches a later instance at its ordinal.

test(
  "each instance's terminal stays on its own instance, and a removal closes its views for good",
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
    const upstream = await startSandboxUpstream({ subprotocol: "tty" });
    sandboxes.cliBase = upstream.base;
    const seats: string[] = [];
    const startCli = sandboxes.startCli.bind(sandboxes);
    sandboxes.startCli = async (sandbox: unknown, seat: AgentSeat) => {
      seats.push(seat.instanceId);
      return startCli(sandbox, seat);
    };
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
      const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: JSON_AUTH, payload: { name: "views" } });
      assert.equal(guild.statusCode, 201, guild.body);
      const guildId = String(guild.json().id);
      const create = async (name: string) => {
        const created = await app.inject({
          method: "POST",
          url: `/api/guilds/${guildId}/agents`,
          headers: JSON_AUTH,
          payload: { name, config: { model: TEST_MODEL, browser: false } },
        });
        assert.equal(created.statusCode, 201, created.body);
        return String(created.json().id);
      };
      const agentId = await create("views-one");
      const otherId = await create("views-two");
      const add = async () => {
        const added = await app.inject({
          method: "POST",
          url: `/api/agents/${agentId}/instances`,
          headers: JSON_AUTH,
          payload: { ordinal: 2 },
        });
        assert.equal(added.statusCode, 201, added.body);
        assert.equal(added.json().logins, "none");
        return String(added.json().id);
      };
      const second = await add();

      const startedSecond = await app.inject({ method: "POST", url: `/api/agents/${agentId}/instances/${second}/cli`, headers: AUTH });
      assert.equal(startedSecond.statusCode, 200, startedSecond.body);
      const startedPrimary = await app.inject({ method: "POST", url: `/api/agents/${agentId}/cli`, headers: AUTH });
      assert.equal(startedPrimary.statusCode, 200, startedPrimary.body);
      assert.deepEqual(seats, [second, agentId], "each start runs on the instance its path names");

      const foreign = await app.inject({ method: "POST", url: `/api/agents/${otherId}/instances/${second}/cli`, headers: AUTH });
      assert.equal(foreign.statusCode, 404, "an instance of another agent is not found");
      const unknown = await app.inject({ method: "GET", url: `/api/agents/${agentId}/instances/inst_missing/cli/tty/`, headers: AUTH });
      assert.equal(unknown.statusCode, 404, unknown.body);
      for (const malformed of ["a%20b", "..%2Fx", "inst_short"]) {
        const view = await app.inject({ method: "POST", url: `/api/agents/${agentId}/instances/${malformed}/cli`, headers: AUTH });
        assert.equal(view.statusCode, 404, `${malformed}: ${view.body}`);
        const removal = await app.inject({ method: "DELETE", url: `/api/agents/${agentId}/instances/${malformed}`, headers: AUTH });
        assert.equal(removal.statusCode, 404, `${malformed}: ${removal.body}`);
      }

      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const base = `ws://127.0.0.1:${port}/api/agents/${agentId}`;
      const touches: Array<[string, string | undefined]> = [];
      const touchSandbox = generation.machines.touchSandbox.bind(generation.machines);
      generation.machines.touchSandbox = (touchedAgent: string, touchedInstance?: string) => {
        touches.push([touchedAgent, touchedInstance]);
        touchSandbox(touchedAgent, touchedInstance);
      };
      const secondSocket = await openWs(`${base}/instances/${second}/cli/tty/ws`, AUTH, "tty");
      const primarySocket = await openWs(`${base}/cli/tty/ws`, AUTH, "tty");
      try {
        secondSocket.send("hello");
        assert.equal((await wsRecv(secondSocket)).text, "echo-text:hello");
        assert.deepEqual(touches, [[agentId, second]], "input on the second instance's view is that instance's activity");
        assert.ok(seats.filter((seat) => seat === second).length >= 2, "the second instance's socket was admitted on it");

        const closed = once(secondSocket, "close");
        const removed = await app.inject({ method: "DELETE", url: `/api/agents/${agentId}/instances/${second}`, headers: AUTH });
        assert.equal(removed.statusCode, 204, removed.body);
        const [code, reason] = await closed;
        assert.equal(code, INSTANCE_REMOVED_CLOSE_CODE, "a removed instance's terminal closes as removed");
        assert.equal(String(reason), "instance removed");

        primarySocket.send("still here");
        assert.equal((await wsRecv(primarySocket)).text, "echo-text:still here", "the primary's terminal stays open");
        assert.deepEqual(touches.at(-1), [agentId, agentId], "input on the primary's view is the primary's activity");
      } finally {
        secondSocket.close();
        primarySocket.close();
      }

      const replacement = await add();
      assert.notEqual(replacement, second);
      const stale = await app.inject({ method: "GET", url: `/api/agents/${agentId}/instances/${second}/cli/tty/`, headers: AUTH });
      assert.equal(stale.statusCode, 404, "a tab left on the removed instance does not reach its replacement");
      const staleStart = await app.inject({ method: "POST", url: `/api/agents/${agentId}/instances/${second}/cli`, headers: AUTH });
      assert.equal(staleStart.statusCode, 404);
      const staleBrowser = await app.inject({ method: "GET", url: `/api/agents/${agentId}/instances/${second}/browser`, headers: AUTH });
      assert.equal(staleBrowser.statusCode, 404);
      const fresh = await app.inject({ method: "POST", url: `/api/agents/${agentId}/instances/${replacement}/cli`, headers: AUTH });
      assert.equal(fresh.statusCode, 200, fresh.body);
      assert.equal(seats.at(-1), replacement);
    } finally {
      for (const id of [...generation.machines.idle.keys()]) {
        generation.machines.cancelIdle(id);
      }
      try {
        app.server.closeAllConnections();
      } catch {
        /* not listening */
      }
      await app.close();
      await generation.close();
      await database.close();
      await upstream.close();
    }
  },
);
