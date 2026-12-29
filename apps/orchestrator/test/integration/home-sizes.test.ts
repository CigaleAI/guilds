import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import type { Database } from "../../src/db/client.js";
import { getMachine } from "../../src/db/machines.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { generationLive } from "../../src/generation/completion.js";
import { sleep } from "../../src/lib/event.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { completionReply } from "../helpers/generation.js";
import { openWs, startSandboxUpstream, wsRecv } from "../helpers/live.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { helperAnswer } from "../helpers/code-sandbox.js";
import { SandboxEngine } from "../helpers/sandbox-engine.js";

// The stored size of a home follows what happened in it: a generation, an operator's session, and
// all its container did before it stopped.

const OWNER = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const JSON_OWNER = { ...OWNER, "content-type": "application/json" };
const dbName = uniqueDbName("agent_platform_home_sizes");
const engine = new SandboxEngine();
const root = tempDir("guilds-sizes-ws-");

let database: Database;
let app: FastifyInstance;
let loop: GenerationLoop;
let guildId: string;
/** What each home holds, in MiB, by its path in its container. */
const sizes = new Map<string, number>();
const previousStream = generationLive.streamCompletion;

before(async () => {
  generationLive.streamCompletion = async function* stream() {
    yield ["done", completionReply("done")];
  };
  engine.run = async (command, options) =>
    command.includes("guilds-code")
      ? helperAnswer({ mib: sizes.get(options?.envs?.GUILDS_AGENT_HOME ?? "") ?? 0 })
      : { exitCode: 0, logs: { stdout: [] } };
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  database = await connect(await createIsolatedDatabase(dbName));
  const db = database.pool;
  await connectModelProvider(db, "org_home", "deepinfra");
  const notes = new NotesStore(tempDir("guilds-sizes-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  loop = generationLoop(db, {
    mcp: mcpPool(db),
    notes,
    workspaceRoot: root,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: await engine.provider({ workspaceRoot: root }),
    artifacts: artifactStore(db, notes.templates),
  });
  app = await buildApp(database, { db, notes, scripts: agentScripts(db), schedules: agentSchedules(db), generation: loop });
  const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: JSON_OWNER, payload: { name: "sizes" } });
  guildId = String(guild.json().id);
});

after(async () => {
  generationLive.streamCompletion = previousStream;
  await loop.close();
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

/** An agent on the guild's one machine, its home holding `mib`. */
async function agentHolding(name: string, mib: number): Promise<{ agentId: string; machineId: string }> {
  const created = await app.inject({
    method: "POST", url: `/api/guilds/${guildId}/agents`, headers: JSON_OWNER, payload: { name, config: { model: TEST_MODEL } },
  });
  assert.equal(created.statusCode, 201, created.body);
  const agentId = String(created.json().id);
  sizes.set(`/home/${agentId}`, mib);
  return { agentId, machineId: String(created.json().machine_id) };
}

/** Runs one turn of the agent; its errors, each its operation and message. */
async function turn(agentId: string): Promise<Array<[string, string]>> {
  const started = await app.inject({ method: "POST", url: `/api/agents/${agentId}/runs`, headers: JSON_OWNER, payload: { message: "go" } });
  assert.equal(started.statusCode, 202, started.body);
  for (let attempt = 0; attempt < 400 && loop.isAgentBusy(agentId); attempt += 1) await sleep(10);
  const run = await app.inject({ method: "GET", url: `/api/runs/${started.json().id}`, headers: OWNER });
  return run.json().errors.map((error: { operation: string; message: string }) => [error.operation, error.message]);
}

async function machineMib(machineId: string): Promise<number | null> {
  return (await getMachine(database.pool, "org_home", machineId))?.workspace_mib ?? null;
}

test("space freed in one agent's home lets the others on a full machine work once its session or its container ends", async (t) => {
  const { agentId: hoarder, machineId } = await agentHolding("hoarder", 900);
  const { agentId: other } = await agentHolding("other", 200);
  await database.pool.query("UPDATE machines SET max_workspace_mib = 1000 WHERE id = $1", [machineId]);
  assert.deepEqual([await turn(hoarder), await turn(other)], [[], []]);
  assert.equal(await machineMib(machineId), 1100);
  const [refused] = await turn(other);
  assert.equal(refused?.[0], "workspace.full");
  assert.match(refused?.[1] ?? "", /machine default holds 1100 MiB, above the 1000 MiB limit/);

  // The operator empties the first home in its terminal, and closes the tab.
  const upstream = await startSandboxUpstream({ subprotocol: "tty" });
  t.after(() => upstream.close());
  t.mock.method(loop.machines, "cliProxyTarget", async () => [upstream.base, {}]);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as { port: number };
  const terminal = await openWs(`ws://127.0.0.1:${port}/api/agents/${hoarder}/cli/tty/ws`, OWNER, "tty");
  const echoed = wsRecv(terminal);
  terminal.send("rm -rf cache");
  assert.equal((await echoed).text, "echo-text:rm -rf cache", "the terminal has the operator's command");
  sizes.set(`/home/${hoarder}`, 100);
  terminal.close();
  for (let attempt = 0; attempt < 200 && (await machineMib(machineId)) !== 300; attempt += 1) await sleep(10);
  assert.equal(await machineMib(machineId), 300);
  assert.deepEqual(await turn(other), []);

  // What a background command wrote since is counted when the container stops.
  sizes.set(`/home/${hoarder}`, 850);
  const stopped = await app.inject({ method: "POST", url: `/api/agents/${hoarder}/instances/${hoarder}/stop`, headers: OWNER });
  assert.equal(stopped.statusCode, 204, stopped.body);
  assert.equal(await machineMib(machineId), 1050);

  // A home that cannot be measured still stops, its size as last measured.
  engine.run = async () => {
    throw new Error("no answer");
  };
  assert.equal((await app.inject({ method: "POST", url: `/api/agents/${other}/instances/${other}/stop`, headers: OWNER })).statusCode, 204);
  assert.equal(await machineMib(machineId), 1050);
  assert.deepEqual(engine.containers, []);
});
