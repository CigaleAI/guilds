import assert from "node:assert/strict";
import { once } from "node:events";
import { after, test } from "node:test";
import { limitedPolicy } from "../helpers/policy.js";
import { PolicyError } from "../../src/policy/index.js";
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
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const AUTH = {
  "X-Guilds-User": "user_operator",
  "X-Guilds-Org": "org_home",
};
const JSON_AUTH = { ...AUTH, "content-type": "application/json" };

const dbName = uniqueDbName("agent_platform_cli");

after(async () => {
  await dropIsolatedDatabase(dbName);
});

/** The code a sandbox view socket the orchestrator accepts and then refuses closes with. */
async function refusedCloseCode(
  url: string,
  headers: Record<string, string>,
  subprotocol = "tty",
): Promise<number> {
  const socket = await openWs(url, headers, subprotocol);
  const [code] = (await once(socket, "close")) as [number];
  return code;
}

test(
  "the CLI tab starts the terminal daemon and proxies it under its secret path",
  { timeout: 60_000 },
  async (t) => {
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
    const secret = `/t/${sandboxes.cliToken}`;
    const policy = limitedPolicy({});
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
      const guild = await app.inject({
        method: "POST",
        url: "/api/guilds",
        headers: JSON_AUTH,
        payload: { name: "cli-desk" },
      });
      assert.equal(guild.statusCode, 201, guild.body);
      const guildId = String(guild.json().id);
      const created = await app.inject({
        method: "POST",
        url: `/api/guilds/${guildId}/agents`,
        headers: JSON_AUTH,
        payload: { name: "cli-plain", config: { model: TEST_MODEL, browser: false } },
      });
      assert.equal(created.statusCode, 201, created.body);
      const agentId = String(created.json().id);
      const machineId = String(created.json().machine_id);

      const asleep = await app.inject({
        method: "GET",
        url: `/api/agents/${agentId}/cli/tty/`,
        headers: AUTH,
      });
      assert.equal(asleep.statusCode, 503, asleep.body);
      assert.equal(asleep.json().detail, "sandbox is not running");

      const started = await app.inject({
        method: "POST",
        url: `/api/agents/${agentId}/cli`,
        headers: AUTH,
      });
      assert.equal(started.statusCode, 200, started.body);
      assert.deepEqual(started.json(), { status: "ready" });
      assert.ok(sandboxes.running.has(machineId));
      assert.deepEqual(sandboxes.browserStarts, []);
      assert.equal(sandboxes.cliStarts, 1);
      assert.ok(generation.machines.idle.has(machineId));

      const page = await app.inject({
        method: "GET",
        url: `/api/agents/${agentId}/cli/tty/`,
        headers: AUTH,
      });
      assert.equal(page.statusCode, 200, page.body);
      assert.equal(page.body, `GET ${secret}`, "the proxy prepends the daemon's secret path");
      assert.equal(page.headers["x-upstream"], "1");
      assert.equal(page.headers["cache-control"], "no-store");
      const token = await app.inject({
        method: "GET",
        url: `/api/agents/${agentId}/cli/tty/token`,
        headers: AUTH,
      });
      assert.equal(token.statusCode, 200, token.body);
      assert.equal(token.body, `GET ${secret}/token`);
      assert.equal(sandboxes.cliStarts, 3, "each proxied request re-checks the daemon");

      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      generation.machines.cancelIdle(machineId);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      generation.machines.armIdle(machineId);
      const armed = generation.machines.idle.get(machineId);
      const socket = await openWs(
        `ws://127.0.0.1:${port}/api/agents/${agentId}/cli/tty/ws`,
        AUTH,
        "tty",
      );
      try {
        assert.equal(socket.protocol, "tty");
        socket.send('{"AuthToken":"x","columns":80,"rows":24}');
        const echoed = await wsRecv(socket);
        assert.equal(echoed.text, 'echo-text:{"AuthToken":"x","columns":80,"rows":24}');
        const restarted = generation.machines.idle.get(machineId);
        assert.ok(restarted);
        assert.notEqual(restarted, armed, "operator input restarts the idle timer");
        policy.standing = limitedPolicy({}, new PolicyError(402, "suspended")).standing;
        const closed = once(socket, "close");
        t.mock.timers.tick(30_000);
        assert.equal((await closed)[0], 1008);
      } finally {
        policy.standing = limitedPolicy({}).standing;
        t.mock.timers.reset();
        socket.close();
      }

      const ttyWs = `ws://127.0.0.1:${port}/api/agents/${agentId}/cli/tty/ws`;
      assert.equal(
        await refusedCloseCode(ttyWs, { "X-Guilds-User": "user_cli_stranger", "X-Guilds-Org": "org_home" }),
        1008,
        "a refused operator's terminal socket closes as a policy violation",
      );
      const cliTarget = sandboxes.cliTarget;
      sandboxes.cliTarget = async () => {
        throw new Error("terminal daemon is restarting");
      };
      try {
        assert.equal(
          await refusedCloseCode(ttyWs, AUTH),
          1013,
          "a refusal on a running machine leaves ttyd to reconnect",
        );
      } finally {
        sandboxes.cliTarget = cliTarget;
      }

      generation.machines.cancelIdle(machineId);
      sandboxes.running.delete(machineId);
      const startsBeforeStopped = sandboxes.cliStarts;
      const stoppedToken = await app.inject({
        method: "GET",
        url: `/api/agents/${agentId}/cli/tty/token`,
        headers: AUTH,
      });
      assert.equal(stoppedToken.statusCode, 503, stoppedToken.body);
      assert.equal(stoppedToken.json().detail, "sandbox is not running");
      assert.equal(
        await refusedCloseCode(ttyWs, AUTH),
        1000,
        "a stopped machine closes the terminal normally, so ttyd stops reconnecting",
      );
      assert.ok(!sandboxes.running.has(machineId), "a refused reconnect does not wake the machine");
      assert.equal(sandboxes.cliStarts, startsBeforeStopped, "nor start its terminal");

      const browserAgent = await app.inject({
        method: "POST",
        url: `/api/guilds/${guildId}/agents`,
        headers: JSON_AUTH,
        payload: { name: "cli-browser", config: { model: TEST_MODEL, browser: true } },
      });
      assert.equal(browserAgent.statusCode, 201, browserAgent.body);
      const browserId = String(browserAgent.json().id);
      const startedBrowser = await app.inject({
        method: "POST",
        url: `/api/agents/${browserId}/cli`,
        headers: AUTH,
      });
      assert.equal(startedBrowser.statusCode, 200, startedBrowser.body);
      assert.deepEqual(sandboxes.browserStarts, [], "the CLI tab starts no Chrome");
      assert.equal(browserAgent.json().machine_id, machineId, "both agents share the organisation's machine");

      generation.machines.cancelIdle(machineId);
      sandboxes.running.delete(machineId);
      assert.equal(
        await refusedCloseCode(`ws://127.0.0.1:${port}/api/agents/${browserId}/browser/vnc/websockify`, AUTH, "binary"),
        1013,
        "the Browser view on a stopped machine keeps its close code",
      );
      assert.ok(!sandboxes.running.has(machineId), "a refused Browser view does not wake the machine");
      assert.deepEqual(sandboxes.browserStarts, [], "nor start Chrome");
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
