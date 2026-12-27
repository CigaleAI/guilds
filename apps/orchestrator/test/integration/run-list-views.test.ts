import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { getAgent } from "../../src/db/agents.js";
import type { Database } from "../../src/db/client.js";
import { insertInstance, newInstanceId } from "../../src/db/instances.js";
import {
  appendRunError,
  completeRun,
  createRun,
  createScheduleRun,
  listRunSummaries,
  listRuns,
} from "../../src/db/runs.js";
import type { RunConfigSnapshot, RunError, RunTurnChange } from "../../src/db/schema/index.js";
import type { RunSummaryView, RunView } from "../../src/db/views.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { userActor } from "../../src/lib/change-actor.js";
import { primaryInstanceId, type InstanceId } from "../../src/lib/instance-ids.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { runSnapshot } from "../helpers/generation.js";
import { ExportSandboxes } from "../helpers/live.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const OWNER = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const SCRIPT_SOURCE = "print('pinned script source')";
const HASHES = { systemPromptHash: "s", taskPromptHash: "t", memoryPromptHash: "m" };

const SNAPSHOT: RunConfigSnapshot = {
  ...runSnapshot(),
  tools: [
    {
      type: "function",
      function: { name: "note_read", description: "Reads a note.", parameters: { type: "object" } },
    },
  ],
  scripts: [
    {
      id: "scr_1",
      name: "report",
      description: "Writes the report",
      parameters: null,
      source: SCRIPT_SOURCE,
      source_hash: "hash",
    },
  ],
};

const FAILURE: RunError = {
  at: "2026-01-01T00:04:00.000Z",
  generation: 1,
  operation: "llm.complete",
  error_type: "ProviderError",
  message: "the provider refused the call",
};

const TURN_CHANGE: RunTurnChange = { call_id: "turn_1", generation: 1, repos: [] };

/** The keys every run in the default list carries, in the order the API sends them. */
const RUN_KEYS = [
  "id",
  "agent_id",
  "status",
  "config_snapshot",
  "errors",
  "generating",
  "system_prompt_hash",
  "task_prompt_hash",
  "memory_prompt_hash",
  "created_at",
  "updated_at",
  "kind",
  "group_chat_through_seq",
  "instance_id",
  "instance_ordinal",
];

const dbName = uniqueDbName("agent_platform_run_list_views");

let database: Database;
let app: FastifyInstance;
let loop: GenerationLoop;
let agentId: string;
let emptyAgentId: string;
let scheduleId: string;
let secondInstanceId: InstanceId;

function minute(value: number): Date {
  return new Date(Date.UTC(2026, 0, 1, 0, value));
}

/** `minute(value)` as the API writes a stored time. */
function apiMinute(value: number): string {
  return minute(value).toISOString().replace(".000Z", "+00:00");
}

async function createAgent(guildId: string, name: string): Promise<string> {
  const agent = await app.inject({
    method: "POST",
    url: `/api/guilds/${guildId}/agents`,
    headers: OWNER,
    payload: { name, config: { model: TEST_MODEL, browser: false } },
  });
  assert.equal(agent.statusCode, 201, agent.body);
  return String(agent.json().id);
}

/** Adds the agent's instance #2, ready on its primary's machine. */
async function addSecondInstance(id: string): Promise<InstanceId> {
  const primary = await getAgent(database.pool, id);
  assert.ok(primary);
  const instanceId = newInstanceId();
  const slots = await database.pool.query<{ free: number }>(
    "SELECT MAX(machine_slot) + 1 AS free FROM agent_instances WHERE machine_id = $1",
    [primary.machine_id],
  );
  await insertInstance(
    database.pool,
    {
      id: instanceId,
      agentId: id,
      ordinal: 2,
      machineId: primary.machine_id,
      machineSlot: Number(slots.rows[0]?.free),
      state: "ready",
    },
    minute(0),
  );
  return instanceId;
}

function requestRuns(id: string, query: string, headers: Record<string, string> = OWNER) {
  return app.inject({ method: "GET", url: `/api/agents/${id}/runs${query}`, headers });
}

async function fullList(): Promise<RunView[]> {
  const response = await requestRuns(agentId, "");
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}

async function summaryList(): Promise<RunSummaryView[]> {
  const response = await requestRuns(agentId, "?view=summary");
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}

function withoutSnapshot(run: RunView): RunSummaryView {
  const { config_snapshot: _snapshot, ...summary } = run;
  return summary;
}

before(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  database = await connect(await createIsolatedDatabase(dbName));
  const db = database.pool;
  await connectModelProvider(db, "org_home", "deepinfra");
  const notes = new NotesStore(tempDir("guilds-run-list-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const root = tempDir("guilds-run-list-ws-");
  loop = generationLoop(db, {
    mcp: mcpPool(db),
    notes,
    workspaceRoot: root,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: new ExportSandboxes(root),
    artifacts: artifactStore(db, notes.templates),
  });
  const schedules = agentSchedules(db);
  app = await buildApp(database, {
    db,
    notes,
    scripts: agentScripts(db),
    schedules,
    generation: loop,
  });
  const guild = await app.inject({
    method: "POST",
    url: "/api/guilds",
    headers: OWNER,
    payload: { name: "run-lists" },
  });
  assert.equal(guild.statusCode, 201, guild.body);
  const guildId = String(guild.json().id);
  agentId = await createAgent(guildId, "worker");
  emptyAgentId = await createAgent(guildId, "idle");
  const routine = await schedules.create(
    userActor({ id: "user_operator", name: "operator" }),
    agentId,
    { when: { cron: "0 9 * * 1" }, description: "Weekly", instruction: "Do the pass." },
  );
  scheduleId = String(routine.id);

  secondInstanceId = await addSecondInstance(agentId);

  const instanceId = primaryInstanceId(agentId);
  const prompts = { agentId, instanceId, configSnapshot: SNAPSHOT, systemContent: "sys", taskContent: "task" };
  await createRun(
    db,
    { ...prompts, ...HASHES, runId: "r_failed", userContent: "hello" },
    minute(1),
  );
  await createRun(
    db,
    {
      ...prompts,
      ...HASHES,
      runId: "r_open",
      instanceId: secondInstanceId,
      userContent: null,
      runMetadata: { turn_changes: [TURN_CHANGE] },
    },
    minute(2),
  );
  await createScheduleRun(
    db,
    {
      ...prompts,
      ...HASHES,
      runId: "r_routine",
      projected: [],
      scheduleId,
      runMetadata: { instruction_hash: "instruction" },
    },
    minute(3),
  );
  await appendRunError(db, "r_failed", FAILURE, minute(4));
  await completeRun(db, "r_failed", minute(5));
});

after(async () => {
  await loop.close();
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

describe("an agent's run list over HTTP", { concurrency: 1 }, () => {
  test("the default list carries each run's snapshot without its scripts, last updated first", async () => {
    const response = await requestRuns(agentId, "");
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.body.includes(SCRIPT_SOURCE), false);
    const { scripts: _scripts, ...publicSnapshot } = SNAPSHOT;
    const shared = {
      agent_id: agentId,
      config_snapshot: publicSnapshot,
      generating: false,
      system_prompt_hash: "s",
      task_prompt_hash: "t",
      memory_prompt_hash: "m",
      group_chat_through_seq: null,
      instance_id: agentId,
      instance_ordinal: 1,
    };
    assert.deepEqual(response.json(), [
      {
        ...shared,
        id: "r_failed",
        kind: "direct",
        status: "completed",
        errors: [FAILURE],
        created_at: apiMinute(1),
        updated_at: apiMinute(5),
      },
      {
        ...shared,
        id: "r_routine",
        kind: "schedule",
        status: "active",
        errors: [],
        created_at: apiMinute(3),
        updated_at: apiMinute(3),
        schedule_id: scheduleId,
        instruction_hash: "instruction",
      },
      {
        ...shared,
        id: "r_open",
        kind: "direct",
        status: "active",
        errors: [],
        created_at: apiMinute(2),
        updated_at: apiMinute(2),
        turn_changes: [TURN_CHANGE],
        instance_id: secondInstanceId,
        instance_ordinal: 2,
      },
    ]);
  });

  test("the summary list is the default list without config_snapshot", async () => {
    const summaries = await summaryList();
    assert.deepEqual(
      summaries.map((run) => run.id),
      ["r_failed", "r_routine", "r_open"],
    );
    for (const run of summaries) {
      assert.equal("config_snapshot" in run, false);
    }
    assert.deepEqual(summaries, (await fullList()).map(withoutSnapshot));
  });

  test("the summary list names each run's instance", async () => {
    assert.deepEqual(
      (await summaryList()).map((run) => [run.id, run.instance_id, run.instance_ordinal]),
      [
        ["r_failed", agentId, 1],
        ["r_routine", agentId, 1],
        ["r_open", secondInstanceId, 2],
      ],
    );
  });

  test("both lists send each run's keys in a fixed order", async () => {
    const runs = await fullList();
    const optionalKeys: Record<string, string[]> = {
      r_failed: [],
      r_routine: ["schedule_id", "instruction_hash"],
      r_open: ["turn_changes"],
    };
    assert.deepEqual(
      runs.map((run) => Object.keys(run)),
      runs.map((run) => [...RUN_KEYS, ...optionalKeys[run.id]!]),
    );
    assert.deepEqual(
      (await summaryList()).map((run) => Object.keys(run)),
      runs.map((run) => Object.keys(run).filter((key) => key !== "config_snapshot")),
    );
  });

  test("both lists mark the generating run", async () => {
    await loop.beginGeneration("r_open", agentId);
    try {
      const summaries = await summaryList();
      assert.deepEqual(
        summaries.filter((run) => run.generating).map((run) => run.id),
        ["r_open"],
      );
      assert.deepEqual(summaries, (await fullList()).map(withoutSnapshot));
    } finally {
      loop.endGeneration("r_open");
    }
  });

  test("an agent without runs lists none in either view", async () => {
    for (const query of ["", "?view=summary"]) {
      const response = await requestRuns(emptyAgentId, query);
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(response.json(), []);
    }
  });

  test("a user who does not see the agent gets a 404 in either view", async () => {
    const user = await app.inject({
      method: "POST",
      url: "/api/users",
      headers: OWNER,
      payload: { name: "stranger" },
    });
    assert.equal(user.statusCode, 201, user.body);
    const stranger = { "X-Guilds-User": String(user.json().id) };
    for (const query of ["", "?view=summary"]) {
      const response = await requestRuns(agentId, query, stranger);
      assert.equal(response.statusCode, 404, response.body);
      assert.deepEqual(response.json(), { detail: "agent not found" });
    }
  });

  test("a view other than summary is refused", async () => {
    for (const view of ["full", ""]) {
      const response = await requestRuns(agentId, `?view=${view}`);
      assert.equal(response.statusCode, 422, response.body);
      const [problem] = response.json().detail;
      assert.deepEqual(problem.loc, ["querystring", "view"]);
      assert.equal(problem.input, view);
    }
  });

  test("a run read on its own carries its config_snapshot", async () => {
    const response = await app.inject({ method: "GET", url: "/api/runs/r_failed", headers: OWNER });
    assert.equal(response.statusCode, 200, response.body);
    const { scripts: _scripts, ...publicSnapshot } = SNAPSHOT;
    assert.deepEqual(response.json().config_snapshot, publicSnapshot);
  });

  test("listRunSummaries reads the rows of listRuns without config_snapshot", async () => {
    const summaries = await listRunSummaries(database.pool, agentId);
    const rows = await listRuns(database.pool, agentId);
    assert.deepEqual(
      summaries,
      rows.map(({ config_snapshot: _snapshot, ...row }) => row),
    );
  });
});
