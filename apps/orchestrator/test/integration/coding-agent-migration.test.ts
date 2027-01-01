import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { applyMigrations } from "../../src/db/client.js";
import { generationLoop, LOOP_TIMINGS } from "../../src/generation/index.js";
import { harnessTurnTiming } from "../../src/generation/harness-loop.js";
import { type GenerationSandboxes } from "../../src/generation/machines.js";
import { sleep } from "../../src/lib/event.js";
import { orchestratorRoot } from "../../src/lib/paths.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { answerOps } from "../helpers/code-sandbox.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { FakeSandboxes, runSnapshot } from "../helpers/generation.js";
import { freePort, recordedEvents, serveHarnessMcp, stubCliSandbox } from "../helpers/harness-cli.js";
import { codeDefaultMachine } from "../helpers/machines.js";
import { connectModelProvider, TEST_MODEL } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const AUTH = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const HEADERS = { ...AUTH, "content-type": "application/json" };
const dbName = uniqueDbName("agent_platform_coding_agent_migration");
const timing = { ...harnessTurnTiming };

after(async () => {
  Object.assign(harnessTurnTiming, timing);
  await dropIsolatedDatabase(dbName);
});

const SUBSCRIPTION_ONLY = "0032_subscription_agents_only";

/** When the subscription-only migration is stamped, as the migrations' journal records it. */
function subscriptionOnlyStamp(): number {
  const journal = path.join(orchestratorRoot(import.meta.url), "drizzle", "meta", "_journal.json");
  const { entries } = JSON.parse(readFileSync(journal, "utf8")) as { entries: Array<{ tag: string; when: number }> };
  const entry = entries.find((item) => item.tag === SUBSCRIPTION_ONLY);
  assert.ok(entry, `no migration ${SUBSCRIPTION_ONLY}`);
  return entry.when;
}

/**
 * Puts the database back as it stood before the subscription-only migration: the wake-up's chain
 * column and index, with later schema additions and migration records removed.
 */
/** Undoes 0046 to 0042: instances take a slot of their machine again, and have no container of their own. */
async function rewindInstanceRuntimesMigrations(pool: Parameters<typeof applyMigrations>[0]): Promise<void> {
  await pool.query("DROP TABLE public.install, public.instance_runtimes");
  await pool.query("ALTER TABLE public.machines ADD COLUMN workspace_mib integer");
  await pool.query("ALTER TABLE public.agent_instances ADD COLUMN machine_slot smallint");
  await pool.query(`UPDATE public.agent_instances i SET machine_slot = seated.slot
                      FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY machine_id ORDER BY id) - 1 AS slot
                              FROM public.agent_instances) seated WHERE seated.id = i.id`);
}

/** Undoes 0040: the agents take back their primary instance's slot, disk, and logins. */
async function rewindAgentInstancesMigration(pool: Parameters<typeof applyMigrations>[0]): Promise<void> {
  await pool.query(`ALTER TABLE public.agents ADD COLUMN machine_slot smallint, ADD COLUMN workspace_mib integer,
                      ADD COLUMN harness_logins jsonb NOT NULL DEFAULT '{}'::jsonb`);
  await pool.query(`UPDATE public.agents a SET machine_slot = i.machine_slot, workspace_mib = i.workspace_mib,
                      harness_logins = i.harness_logins FROM public.agent_instances i WHERE i.id = a.id`);
  await pool.query("ALTER TABLE public.agents ALTER COLUMN machine_slot SET NOT NULL");
  await pool.query("ALTER TABLE public.agents ADD CONSTRAINT agents_machine_slot_key UNIQUE (machine_id, machine_slot)");
  await pool.query("ALTER TABLE public.agents ADD CONSTRAINT agents_machine_slot_range CHECK (machine_slot >= 0 AND machine_slot < 32)");
  await pool.query("ALTER TABLE public.runs DROP COLUMN instance_id, DROP COLUMN instance_ordinal, DROP COLUMN scheduled_for");
  await pool.query("ALTER TABLE public.schedules DROP COLUMN instance_id, DROP COLUMN paused_reason, DROP COLUMN paused_instance_id");
  await pool.query("ALTER TABLE public.run_wakes DROP CONSTRAINT run_wakes_cancel_reason_check");
  await pool.query("ALTER TABLE public.run_wakes ADD CONSTRAINT run_wakes_cancel_reason_check CHECK (cancel_reason IN ('replaced', 'agent', 'operator', 'limit'))");
  await pool.query("DROP TABLE public.agent_instances");
  await pool.query("DROP FUNCTION public.take_home_ownership_lock()");
  await pool.query("ALTER TABLE public.agents DROP COLUMN deleting_at");
  await pool.query("ALTER TABLE public.agents DROP CONSTRAINT agents_id_machine_key");
}

/** Undoes 0048: the agent's Prompt, its versions, and what points at them take the names the earlier migrations gave them. */
async function rewindPromptNamesMigration(pool: Parameters<typeof applyMigrations>[0]): Promise<void> {
  await pool.query(`ALTER TABLE public.studio_drafts DROP CONSTRAINT studio_drafts_resource_kind_check,
                      ADD CONSTRAINT studio_drafts_resource_kind_check CHECK (resource_kind = 'agent_task')`);
  await pool.query("ALTER INDEX public.file_changes_by_prompt_agent RENAME TO file_changes_by_task_agent");
  await pool.query("ALTER TABLE public.file_changes RENAME CONSTRAINT file_changes_prompt_agent_id_fkey TO file_changes_task_agent_id_fkey");
  await pool.query("ALTER TABLE public.file_changes RENAME COLUMN prompt_agent_id TO task_agent_id");
  await pool.query("ALTER INDEX public.runs_by_agent_prompt_hash RENAME TO runs_by_agent_task_hash");
  await pool.query("ALTER TABLE public.runs RENAME COLUMN agent_prompt_hash TO task_prompt_hash");
  await pool.query("ALTER INDEX public.prompt_revisions_by_agent RENAME TO task_revisions_by_agent");
  for (const constraint of ["pkey", "agent_version_unique", "agent_org_fkey", "org_id_fkey"]) {
    await pool.query(`ALTER TABLE public.prompt_revisions RENAME CONSTRAINT prompt_revisions_${constraint} TO task_revisions_${constraint}`);
  }
  await pool.query("ALTER TABLE public.prompt_revisions RENAME TO task_revisions");
  for (const column of ["", "_version", "_hash", "_updated_at"]) {
    await pool.query(`ALTER TABLE public.agents RENAME COLUMN prompt${column} TO task${column}`);
  }
}

async function rewindSubscriptionOnlyMigration(pool: Parameters<typeof applyMigrations>[0]): Promise<void> {
  await pool.query("ALTER TABLE public.group_messages DROP COLUMN objective_id");
  await pool.query("ALTER TABLE public.operator_requests DROP COLUMN objective_id");
  await pool.query(
    "DROP TABLE public.objective_runs, public.objective_activity, public.objective_spec_revisions, public.objective_brief_entries, public.objectives",
  );
  await pool.query("DROP TABLE public.org_tool_result_limits");
  await pool.query("ALTER TABLE public.orgs DROP COLUMN tool_result_max_bytes");
  await pool.query("ALTER TABLE public.config_changes DROP CONSTRAINT config_changes_target_kind_check");
  await pool.query(
    "ALTER TABLE public.config_changes ADD CONSTRAINT config_changes_target_kind_check CHECK (target_kind IN ('routine', 'access', 'guild_text', 'collection', 'note', 'file'))",
  );
  await rewindPromptNamesMigration(pool);
  await pool.query("DROP TABLE public.operator_requests");
  await pool.query("ALTER TABLE public.group_messages DROP COLUMN request_id, DROP COLUMN answer_to_request_id");
  await pool.query("DROP TABLE public.guild_daily_usage");
  await pool.query("DROP TABLE public.daily_usage_collection");
  await rewindInstanceRuntimesMigrations(pool);
  await rewindAgentInstancesMigration(pool);
  await pool.query("DROP TABLE public.machine_cleanup");
  await pool.query("DROP TABLE public.video_jobs");
  await pool.query("ALTER TABLE public.orgs DROP COLUMN max_file_mib");
  await pool.query("DROP INDEX public.run_wakes_by_run");
  await pool.query("ALTER TABLE public.run_wakes ADD COLUMN root_run_id text");
  await pool.query("CREATE INDEX run_wakes_by_root ON public.run_wakes USING btree (root_run_id, state)");
  await pool.query("DELETE FROM public.__drizzle_migrations WHERE created_at >= $1", [subscriptionOnlyStamp()]);
}

type MessageView = { seq: number; payload: { role: string; tool_calls?: Array<{ function: { name: string } }> }; metadata: Record<string, unknown> };

test("a coding agent migrated to a subscription agent runs a turn of its CLI, and its old run still opens", { timeout: 120_000 }, async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  harnessTurnTiming.pollMs = 50;
  const database = await connect(await createIsolatedDatabase(dbName));
  const db = database.pool;
  await connectModelProvider(db, "org_home", "deepinfra");
  const notes = new NotesStore(tempDir("guilds-coding-migration-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const artifacts = artifactStore(db, notes.templates);
  const stub = stubCliSandbox("claude", recordedEvents("claude-code"));
  answerOps(stub.sandbox, { check: { installed: true, version: "9.9.9 (stub)", credential: "secret" } });
  const sandboxes = new FakeSandboxes();
  sandboxes.container = stub.sandbox;
  const port = await freePort();
  const loop = generationLoop(
    db,
    {
      notes,
      workspaceRoot: tempDir("guilds-coding-migration-ws-"),
      harnessMcpUrl: `http://127.0.0.1:${port}`,
      sandboxes: sandboxes as unknown as GenerationSandboxes,
      mcp: mcpPool(db),
      artifacts,
    },
    { ...LOOP_TIMINGS, idleTimeoutMs: 0 },
  );
  const listener = await serveHarnessMcp(loop, port);
  const app = await buildApp(database, {
    db,
    notes,
    artifacts,
    scripts: agentScripts(db),
    schedules: agentSchedules(db),
    generation: loop,
  });
  const settled = async (runId: string) => {
    for (let attempt = 0; attempt < 400 && loop.isGenerating(runId); attempt += 1) {
      await sleep(25);
    }
    return (await app.inject({ method: "GET", url: `/api/runs/${runId}`, headers: HEADERS })).json();
  };
  try {
    const machineId = await codeDefaultMachine(app, HEADERS);
    await db.query("UPDATE machines SET harnesses = $2 WHERE id = $1", [machineId, ["claude-code"]]);
    const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: HEADERS, payload: { name: "coders" } });
    assert.equal(guild.statusCode, 201, guild.body);
    const created = await app.inject({
      method: "POST",
      url: `/api/guilds/${String(guild.json().id)}/agents`,
      headers: HEADERS,
      payload: { name: "coder", config: { model: TEST_MODEL, temperature: 0.4 }, machine_id: machineId },
    });
    assert.equal(created.statusCode, 201, created.body);
    const agentId = String(created.json().id);

    // The agent as a coding agent stored it, with a run it made through `code_task`.
    await rewindSubscriptionOnlyMigration(db);
    await db.query(
      `UPDATE agents SET config = config || '{"coding": true, "harness": "claude-code", "max_steps": 200}'::jsonb WHERE id = $1`,
      [agentId],
    );
    const now = new Date().toISOString();
    await db.query(
      `INSERT INTO runs (id, agent_id, status, config_snapshot, metadata, created_at, updated_at, org_id)
       VALUES ('run_old', $1, 'completed', $2, $3, $4, $4, 'org_home')`,
      [
        agentId,
        JSON.stringify({ ...runSnapshot(), coding: true, harness: "claude-code" }),
        JSON.stringify({ repos: [{ repository: "site", files_changed: 1 }], continued_by_run_id: "run_next" }),
        now,
      ],
    );
    const message = (seq: number, payload: Record<string, unknown>, metadata: Record<string, unknown>) =>
      db.query("INSERT INTO messages (run_id, seq, payload, metadata, created_at) VALUES ('run_old', $1, $2, $3, $4)", [
        seq,
        JSON.stringify(payload),
        JSON.stringify(metadata),
        now,
      ]);
    await message(0, { role: "system", content: "Guidelines" }, { source: "system" });
    await message(1, { role: "user", content: "Carry on from the hand-off." }, { generation: 1, source: "continuation", previous_run_id: "run_prev" });
    await message(
      2,
      { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "code_task", arguments: "{}" } }] },
      { generation: 1 },
    );
    await message(
      3,
      { role: "tool", tool_call_id: "call_1", content: "Changed the greeting." },
      { generation: 1, tool_name: "code_task", truncated: false, harness: "claude-code", repository: "site", files_changed: 1, start_sha: "a", end_sha: "b" },
    );
    await applyMigrations(db);

    // The agent is a subscription agent on the harness it delegated to.
    const agent = await app.inject({ method: "GET", url: `/api/agents/${agentId}`, headers: HEADERS });
    assert.equal(agent.statusCode, 200, agent.body);
    assert.equal(agent.json().model_source, "subscription");
    assert.equal(agent.json().config.model, null);
    assert.equal(agent.json().config.harness, "claude-code");
    assert.equal(agent.json().config.temperature, 1, "its model-loop settings take their defaults");
    assert.equal(agent.json().config.max_steps, 200);
    assert.equal("coding" in agent.json().config, false);

    // Its old run opens with every message, its code_task call among them.
    const old = await app.inject({ method: "GET", url: "/api/runs/run_old", headers: HEADERS });
    assert.equal(old.statusCode, 200, old.body);
    assert.equal(old.json().config_snapshot.model, runSnapshot().model, "the run keeps the model it ran on");
    assert.equal("coding" in old.json().config_snapshot, false);
    const oldMessages = await app.inject({ method: "GET", url: "/api/runs/run_old/messages", headers: HEADERS });
    assert.equal(oldMessages.statusCode, 200, oldMessages.body);
    const rows = oldMessages.json() as MessageView[];
    assert.deepEqual(rows.map((row) => row.payload.role), ["system", "user", "assistant", "tool"]);
    assert.equal(rows[1]?.metadata.source, "system");
    assert.equal(rows[2]?.payload.tool_calls?.[0]?.function.name, "code_task");
    assert.deepEqual(rows[3]?.metadata, { generation: 1, tool_name: "code_task", truncated: false });

    // A message to it runs one turn of its CLI.
    const run = await app.inject({
      method: "POST",
      url: `/api/agents/${agentId}/runs`,
      headers: HEADERS,
      payload: { message: "Make the greeting name the guild." },
    });
    assert.equal(run.statusCode, 202, run.body);
    const turn = await settled(String(run.json().id));
    assert.deepEqual(turn.errors, []);
    assert.equal(turn.config_snapshot.model, null);
    assert.equal(stub.calls().length, 1);
    const turnRows = (await app.inject({ method: "GET", url: `/api/runs/${String(run.json().id)}/messages`, headers: HEADERS })).json() as MessageView[];
    assert.ok(turnRows.some((row) => row.metadata.from_harness === "claude-code"));
  } finally {
    await app.close();
    await listener.close();
    await loop.close();
    await database.close();
  }
});
