import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { buildApp } from "../../src/app.js";
import { NO_HIDDEN_GUILDS } from "../../src/artifacts/types.js";
import { artifactStore, type ArtifactStore } from "../../src/artifacts/store.js";
import type { Database } from "../../src/db/client.js";
import { getRun, listMessages } from "../../src/db/runs.js";
import type { ToolCall } from "../../src/db/schema/index.js";
import { getSchedule, listSchedules } from "../../src/db/schedules.js";
import { generationLive } from "../../src/generation/completion.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { toolSchemaName } from "../../src/generation/offered-tools.js";
import { userActor } from "../../src/lib/change-actor.js";
import { newId } from "../../src/lib/ids.js";
import type { JsonObject } from "../../src/lib/json.js";
import type { ModelRequest } from "../../src/llm/completion.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { resolveStudioFocus } from "../../src/studio/focus.js";
import { loadToolCalls } from "../../src/studio/tool-usage.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { completionCalling, completionReply, toolCall } from "../helpers/generation.js";
import { ExportSandboxes } from "../helpers/live.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { userRow } from "../helpers/users.js";

const OWNER = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const OPERATOR = userActor({ id: "user_operator", name: "operator" });
/** What a model request offers of a tool. */
const OfferedTool = Type.Object({ function: Type.Object({ name: Type.String() }) });
const TIMING = { cron: "0 9 * * 1" };
const COPY = { description: "Weekly sweep", instruction: "Sweep the feed." };
const WINDOW = { timezone: "Europe/Paris", start: "09:00", end: "18:00", max_wakes: 2 };

/** Each operation: its arguments on a routine, what its result opens with, and the change it logs. */
const OPERATIONS: ReadonlyArray<{
  op: string;
  args: (scheduleId: string) => JsonObject;
  result: RegExp;
  logged: string | null;
}> = [
  { op: "create_cron", args: () => ({ ...TIMING, ...COPY }), result: /^created sch_/, logged: "create" },
  { op: "create_window", args: () => ({ ...WINDOW, ...COPY }), result: /^created sch_/, logged: "create" },
  { op: "list", args: () => ({}), result: /Weekly sweep/, logged: null },
  { op: "update", args: (id) => ({ schedule_id: id, instruction: "Post it." }), result: /^updated sch_/, logged: "update" },
  { op: "pause", args: (id) => ({ schedule_id: id }), result: /^paused sch_/, logged: "update" },
  { op: "resume", args: (id) => ({ schedule_id: id }), result: /^resumed sch_/, logged: "update" },
  { op: "delete", args: (id) => ({ schedule_id: id }), result: /^deleted sch_/, logged: "delete" },
];
const SPELLINGS = ["routines", "schedule"] as const;
const OFFERED = OPERATIONS.map(({ op }) => `routines_${op}`);

/** A call's result in the run: what the model read, and the tool the run records it under. */
type Result = { content: string; tool: string; id: string };

const dbName = uniqueDbName("agent_platform_routine_tools");
const previousStream = generationLive.streamCompletion;
/** The calls the model makes in its next step; it answers with text once it has none. */
let planned: ToolCall[] = [];
/** The tool names each model step was offered. */
const offers: string[][] = [];

let database: Database;
let artifacts: ArtifactStore;
let app: FastifyInstance;
let loop: GenerationLoop;
let guildId: string;
let agentId: string;
let otherAgentId: string;

function offeredNames(request: ModelRequest): string[] {
  return (request.tools ?? []).flatMap((tool) => (Value.Check(OfferedTool, tool) ? [tool.function.name] : []));
}

async function newAgent(name: string): Promise<string> {
  const created = await app.inject({
    method: "POST",
    url: `/api/guilds/${guildId}/agents`,
    headers: OWNER,
    payload: { name, config: { model: TEST_MODEL, browser: false } },
  });
  assert.equal(created.statusCode, 201, created.body);
  return String(created.json().id);
}

before(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  generationLive.streamCompletion = async function* stream(request: ModelRequest) {
    offers.push(offeredNames(request));
    const calls = planned;
    planned = [];
    yield ["done", calls.length ? completionCalling(calls) : completionReply("noted")];
  };
  database = await connect(await createIsolatedDatabase(dbName));
  await connectModelProvider(database.pool, "org_home", "deepinfra");
  const notes = new NotesStore(tempDir("guilds-routine-tools-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const root = tempDir("guilds-routine-tools-ws-");
  artifacts = artifactStore(database.pool, notes.templates);
  loop = generationLoop(database.pool, {
    mcp: mcpPool(database.pool),
    notes,
    workspaceRoot: root,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: new ExportSandboxes(root),
    artifacts,
  });
  app = await buildApp(database, {
    db: database.pool,
    notes,
    scripts: agentScripts(database.pool),
    schedules: agentSchedules(database.pool),
    generation: loop,
  });
  const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: OWNER, payload: { name: "routine-tools" } });
  assert.equal(guild.statusCode, 201, guild.body);
  guildId = String(guild.json().id);
  agentId = await newAgent("keeper");
  otherAgentId = await newAgent("neighbour");
});

beforeEach(async () => {
  planned = [];
  offers.length = 0;
  await database.pool.query("DELETE FROM bindings WHERE scope = 'agent'");
  await database.pool.query("DELETE FROM schedules");
});

after(async () => {
  generationLive.streamCompletion = previousStream;
  await loop.close();
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

/** Turns the agent's tool on or off as the operator does, and returns the binding the API answers with. */
async function setAccess(tool: string, enabled: boolean): Promise<{ id: string; catalog_id: string }> {
  const response = await app.inject({
    method: "PUT",
    url: "/api/bindings",
    headers: OWNER,
    payload: { catalog_kind: "native_tool", catalog_id: tool, scope: "agent", scope_id: agentId, enabled },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}

async function selectOnly(op: string): Promise<void> {
  for (const other of OPERATIONS) {
    await setAccess(`routines_${other.op}`, other.op === op);
  }
}

async function newRoutine(owner: string, description = COPY.description): Promise<string> {
  const routine = await loop.schedules.create(OPERATOR, owner, { when: TIMING, description, instruction: COPY.instruction });
  return String(routine.id);
}

async function results(runId: string): Promise<Result[]> {
  return (await listMessages(database.pool, runId)).flatMap(({ payload, metadata }) =>
    payload.role === "tool"
      ? [{ content: payload.content, tool: String(metadata.tool_name), id: payload.tool_call_id }]
      : [],
  );
}

async function newRun(): Promise<string> {
  return (await loop.runs.createRun(agentId, null)).id;
}

/** The results of the model making `calls` in one step of the run. */
async function callTools(runId: string, calls: ToolCall[]): Promise<Result[]> {
  planned = calls;
  await loop.addMessage(runId, "go on");
  await loop.generations.task(runId);
  const ids = calls.map((call) => call.id);
  return (await results(runId)).filter((result) => ids.includes(result.id));
}

/** The change-log entry of a tool call: its operation and the tool it names; null when it logged none. */
async function changeOf(callId: string): Promise<{ operation: string; tool_name: string; run_id: string } | null> {
  const found = await database.pool.query<{ operation: string; tool_name: string; run_id: string }>(
    "SELECT operation, tool_name, run_id FROM config_changes WHERE tool_call_id = $1",
    [callId],
  );
  return found.rows[0] ?? null;
}

async function waitFor<T>(what: string, read: () => Promise<T | null>): Promise<T> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const found = await read();
    if (found !== null) return found;
    await sleep(25);
  }
  return assert.fail(`no ${what}`);
}

/** The agent's newest run of `kind`, once it completed. */
function completedRun(kind: "group" | "schedule"): Promise<string> {
  return waitFor(`completed ${kind} run`, async () => {
    const found = await database.pool.query<{ id: string }>(
      "SELECT id FROM runs WHERE agent_id = $1 AND kind = $2 AND status = 'completed' ORDER BY created_at DESC LIMIT 1",
      [agentId, kind],
    );
    return found.rows[0]?.id ?? null;
  });
}

function routineNames(names: string[]): string[] {
  return names.filter((name) => /^(routines|schedule)_/.test(name));
}

describe("the routine tools", { concurrency: 1 }, () => {
  for (const { op, args, result, logged } of OPERATIONS) {
    test(`with only ${op} selected, both names run it alike and every other tool is refused`, async () => {
      await selectOnly(op);
      for (const spelling of SPELLINGS) {
        const routineId = await newRoutine(agentId);
        if (op === "resume") await loop.schedules.setPaused(OPERATOR, agentId, routineId, true);
        const runId = await newRun();
        const selected = toolCall(newId("call"), `${spelling}_${op}`, args(routineId));
        const [done] = await callTools(runId, [selected]);
        assert.match(done?.content ?? "", result);
        assert.equal(done?.tool, `routines_${op}`);
        assert.deepEqual(
          await changeOf(selected.id),
          logged && { operation: logged, tool_name: `routines_${op}`, run_id: runId },
        );
        assert.deepEqual(routineNames(offers.at(-1) ?? []), [`routines_${op}`]);

        const untouched = await newRoutine(agentId);
        const standing = await listSchedules(database.pool, agentId);
        const others = OPERATIONS.filter((other) => other.op !== op).flatMap((other) =>
          SPELLINGS.map((name) => toolCall(newId("call"), `${name}_${other.op}`, other.args(untouched))),
        );
        const refused = await callTools(runId, others);
        assert.equal(refused.length, 12);
        for (const { content } of refused) assert.match(content, /^ERROR: tool routines_\w+ is not offered this run/);
        assert.deepEqual(await listSchedules(database.pool, agentId), standing);
      }

      const revokedRun = await newRun();
      await setAccess(`routines_${op}`, false);
      const kept = await newRoutine(agentId);
      const before = await listSchedules(database.pool, agentId);
      const revoked = await callTools(
        revokedRun,
        SPELLINGS.map((name) => toolCall(newId("call"), `${name}_${op}`, args(kept))),
      );
      assert.equal(revoked.length, 2);
      for (const { content } of revoked) assert.match(content, /is not offered this run/);
      assert.deepEqual(await listSchedules(database.pool, agentId), before);
    });
  }

  test("a group chat run deletes its own routine under either name with the same audit", async () => {
    await selectOnly("delete");
    for (const spelling of SPELLINGS) {
      const routineId = await newRoutine(agentId);
      const call = toolCall(newId("call"), `${spelling}_delete`, { schedule_id: routineId });
      planned = [call];
      const posted = await app.inject({
        method: "POST",
        url: `/api/guilds/${guildId}/group-chat/messages`,
        headers: OWNER,
        payload: { content: "@keeper delete the test routine" },
      });
      assert.equal(posted.statusCode, 202, posted.body);
      const change = await waitFor("logged delete", () => changeOf(call.id));
      const run = await getRun(database.pool, change.run_id);
      assert.equal(run?.kind, "group");
      assert.deepEqual(change, { operation: "delete", tool_name: "routines_delete", run_id: run?.id });
      assert.equal(await getSchedule(database.pool, agentId, routineId), null);
      await waitFor("idle chat", async () => (loop.groupChat.isDispatching(guildId) || loop.isAgentBusy(agentId) ? null : true));
      assert.deepEqual((await results(change.run_id)).map((item) => item.tool), ["routines_delete"]);
    }
  });

  test("another agent's routine is neither changed nor described under either name", async () => {
    const foreign = await newRoutine(otherAgentId, "Neighbour's private plan");
    const before = await getSchedule(database.pool, otherAgentId, foreign);
    const onRoutine = OPERATIONS.filter(({ op }) => ["update", "pause", "resume", "delete"].includes(op));
    const calls = onRoutine.flatMap(({ op, args }) =>
      SPELLINGS.map((name) => toolCall(newId("call"), `${name}_${op}`, args(foreign))),
    );
    const refused = await callTools(await newRun(), calls);
    assert.equal(refused.length, 8);
    for (const { content } of refused) {
      assert.match(content, /^ERROR: schedule not found/);
      assert.doesNotMatch(content, /private plan|neighbour|Sweep/i);
    }
    assert.deepEqual(await getSchedule(database.pool, otherAgentId, foreign), before);
  });

  test("a scheduled run is offered no routine tool and is refused each under either name", async () => {
    const routineId = await newRoutine(agentId);
    const before = (await listSchedules(database.pool, agentId)).map((row) => row.id);
    planned = OPERATIONS.flatMap(({ op, args }) =>
      SPELLINGS.map((name) => toolCall(newId("call"), `${name}_${op}`, args(routineId))),
    );
    const fired = await app.inject({ method: "POST", url: `/api/agents/${agentId}/schedules/${routineId}/trigger`, headers: OWNER });
    assert.equal(fired.statusCode, 201, fired.body);
    const refused = await results(await completedRun("schedule"));
    assert.equal(refused.length, 14);
    for (const { content } of refused) assert.match(content, /is not offered this run/);
    for (const names of offers) assert.deepEqual(routineNames(names), []);
    assert.ok(offers.length);
    assert.deepEqual((await listSchedules(database.pool, agentId)).map((row) => row.id), before);
  });

  test("a new run and the agent's access name each routine tool once, by its own name", async () => {
    await callTools(await newRun(), []);
    assert.deepEqual(routineNames(offers.at(-1) ?? []), OFFERED);
    const agent = await app.inject({ method: "GET", url: `/api/agents/${agentId}`, headers: OWNER });
    const listed: string[] = agent.json().access.tools.map((tool: { name: string }) => tool.name);
    assert.deepEqual(routineNames(listed), OFFERED);
  });

  test("a run started with the tools under both names offers each once and keeps both callable", async () => {
    const runId = await newRun();
    const snapshot = (await getRun(database.pool, runId))?.config_snapshot;
    assert.ok(snapshot);
    const earlier = snapshot.tools.flatMap((tool) => {
      const name = toolSchemaName(tool);
      return name.startsWith("routines_")
        ? [{ ...tool, function: { ...tool.function, name: name.replace("routines_", "schedule_"), description: "use schedule_list" } }, tool]
        : [tool];
    });
    await database.pool.query("UPDATE runs SET config_snapshot = $2 WHERE id = $1", [runId, JSON.stringify({ ...snapshot, tools: earlier })]);
    const routineId = await newRoutine(agentId);
    const [paused] = await callTools(runId, [toolCall(newId("call"), "schedule_pause", { schedule_id: routineId })]);
    assert.match(paused?.content ?? "", /^paused /);
    assert.deepEqual(routineNames(offers.at(-1) ?? []), OFFERED);
  });

  test("a binding set by either name is one stored binding, shown by the tool's own name", async () => {
    const stored = async () =>
      (
        await database.pool.query<{ catalog_id: string; scope: string; enabled: boolean }>(
          "SELECT catalog_id, scope, enabled FROM bindings WHERE catalog_id IN ('schedule_list', 'routines_list') ORDER BY scope",
        )
      ).rows;
    assert.deepEqual(await stored(), [{ catalog_id: "schedule_list", scope: "platform", enabled: true }]);
    const first = await setAccess("schedule_list", true);
    const second = await setAccess("routines_list", false);
    assert.equal(second.id, first.id);
    assert.deepEqual([first.catalog_id, second.catalog_id], ["routines_list", "routines_list"]);
    assert.deepEqual(await stored(), [
      { catalog_id: "schedule_list", scope: "agent", enabled: false },
      { catalog_id: "schedule_list", scope: "platform", enabled: true },
    ]);
    const reset = await app.inject({
      method: "DELETE",
      url: `/api/bindings?catalog_kind=native_tool&catalog_id=routines_list&scope=agent&scope_id=${agentId}`,
      headers: OWNER,
    });
    assert.equal(reset.statusCode, 204, reset.body);
    assert.equal((await stored()).length, 1);
  });

  test("calls recorded under either name count as one tool's in Studio", async () => {
    const runId = await newRun();
    const since = new Date();
    const calls = SPELLINGS.map((name) => toolCall(newId("call"), `${name}_list`));
    await callTools(runId, calls);
    await database.pool.query(
      `UPDATE messages SET metadata = jsonb_set(metadata, '{tool_name}', '"schedule_list"')
       WHERE run_id = $1 AND metadata->>'tool_call_id' = $2`,
      [runId, calls[1]?.id],
    );
    const window = { since, until: new Date(), errorsOnly: false, cursor: null };
    for (const name of SPELLINGS) {
      const page = await loadToolCalls(database.pool, guildId, `${name}_list`, window);
      assert.deepEqual(new Set(page.calls.map((call) => call.call_id)), new Set(calls.map((call) => call.id)));
    }
    const operator = { orgId: "org_home", sourceGuildId: guildId, hidden: NO_HIDDEN_GUILDS, user: userRow() };
    await database.pool.query("UPDATE messages SET created_at = created_at - interval '60 days' WHERE created_at < $1", [since]);
    const pinned = await resolveStudioFocus({ db: database.pool, artifacts }, operator, { kind: "tool", tool_name: "schedule_list" }, new Date());
    assert.equal(pinned.focus.tool_name, "routines_list");
    assert.match(pinned.content, new RegExp(`${agentId}: 2 calls, 0 failed`));
    assert.doesNotMatch(pinned.content, /schedule_list/);
  });
});
