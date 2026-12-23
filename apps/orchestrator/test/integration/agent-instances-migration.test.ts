import assert from "node:assert/strict";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";
import { applyMigrations, createPool } from "../../src/db/client.js";
import { insertInstance, listInstances, newInstanceId, protectedHomes } from "../../src/db/instances.js";
import { withTransaction } from "../../src/db/pg.js";
import { orchestratorRoot } from "../../src/lib/paths.js";
import { reportPoolError } from "../../src/observability/runtime.js";
import { tempDir } from "../helpers/env.js";
import { agentConfig, runSnapshot } from "../helpers/generation.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// Migration 0040 turns every agent into its own primary instance and makes the seat rules
// constraints: a run names an instance of its own agent, an active run has one, and an instance sits
// on its agent's machine.

const dbName = uniqueDbName("agent_platform_agent_instances");
let pool: Pool;
const now = new Date().toISOString();

function chainBefore(tag: string): string {
  const folder = path.join(tempDir("migrations-"), "drizzle");
  cpSync(path.join(orchestratorRoot(import.meta.url), "drizzle"), folder, { recursive: true });
  const journalPath = path.join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  journal.entries = journal.entries.slice(0, journal.entries.findIndex((entry) => entry.tag === tag));
  writeFileSync(journalPath, JSON.stringify(journal));
  return folder;
}

before(async () => {
  pool = await createPool(await createIsolatedDatabase(dbName), reportPoolError);
  await migrate(drizzle(pool), {
    migrationsFolder: chainBefore("0040_agent_instances"),
    migrationsSchema: "public",
    migrationsTable: "__drizzle_migrations",
  });
  await pool.query("INSERT INTO public.orgs (id, name, slug, created_at, updated_at) VALUES ('org_1', 'Org', 'org', $1, $1)", [now]);
  await pool.query("INSERT INTO public.guilds (id, name, org_id, created_at, updated_at) VALUES ('guild_1', 'g', 'org_1', $1, $1)", [now]);
  for (const machine of ["mach_1", "mach_2"]) {
    await pool.query(
      "INSERT INTO public.machines (id, org_id, name, box, created_at, updated_at) VALUES ($1, 'org_1', $1, 'standard', $2, $2)",
      [machine, now],
    );
  }
  const agent = (id: string, slot: number, mib: number | null, logins: Record<string, unknown>) =>
    pool.query(
      `INSERT INTO public.agents (id, guild_id, name, config, created_at, updated_at, org_id, task, task_hash, task_updated_at,
                                  machine_id, machine_slot, workspace_mib, harness_logins)
       VALUES ($1, 'guild_1', $1, $2, $3, $3, 'org_1', '', '', $3, 'mach_1', $4, $5, $6)`,
      [id, JSON.stringify(agentConfig()), now, slot, mib, JSON.stringify(logins)],
    );
  await agent("a_one", 0, 120, { claude: { seen_at: now, account: "one@example.test" } });
  await agent("a_two", 3, null, {});
  const run = (id: string, agentId: string, status: string) =>
    pool.query(
      `INSERT INTO public.runs (id, agent_id, status, config_snapshot, created_at, updated_at, org_id)
       VALUES ($1, $2, $3, $4, $5, $5, 'org_1')`,
      [id, agentId, status, JSON.stringify(runSnapshot(agentConfig())), now],
    );
  await run("run_active", "a_one", "active");
  await run("run_completed", "a_one", "completed");
  await run("run_two", "a_two", "completed");
  await applyMigrations(pool);
});

after(async () => {
  await pool?.end();
  await dropIsolatedDatabase(dbName);
});

async function rejects(sql: string, params: unknown[], constraint: string): Promise<void> {
  await assert.rejects(pool.query(sql, params), (error: { constraint?: string }) => error.constraint === constraint);
}

test("every agent becomes its own ready primary, in its slot, with its disk and logins", async () => {
  const one = await listInstances(pool, "a_one");
  assert.equal(one.length, 1);
  assert.deepEqual(
    { id: one[0]?.id, ordinal: one[0]?.ordinal, machine: one[0]?.machine_id, slot: one[0]?.machine_slot, state: one[0]?.state, mib: one[0]?.workspace_mib },
    { id: "a_one", ordinal: 1, machine: "mach_1", slot: 0, state: "ready", mib: 120 },
  );
  assert.deepEqual(one[0]?.harness_logins, { claude: { seen_at: now, account: "one@example.test" } });
  const two = await listInstances(pool, "a_two");
  assert.deepEqual([two[0]?.machine_slot, two[0]?.workspace_mib, two[0]?.harness_logins], [3, null, {}]);
  const columns = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'agents' AND column_name IN ('machine_slot', 'workspace_mib', 'harness_logins')`,
  );
  assert.equal(columns.rowCount, 0);
});

test("the backfill gives active and completed runs their agent's primary, ordinal 1", async () => {
  const rows = await pool.query<{ id: string; instance_id: string; instance_ordinal: number }>(
    "SELECT id, instance_id, instance_ordinal FROM public.runs ORDER BY id",
  );
  assert.deepEqual(
    rows.rows.map((row) => [row.id, row.instance_id, row.instance_ordinal]),
    [
      ["run_active", "a_one", 1],
      ["run_completed", "a_one", 1],
      ["run_two", "a_two", 1],
    ],
  );
});

test("a run cannot name another agent's instance, and an active run cannot lack one", async () => {
  await rejects(
    `INSERT INTO public.runs (id, agent_id, status, config_snapshot, created_at, updated_at, org_id, instance_id, instance_ordinal)
     VALUES ('run_cross', 'a_one', 'completed', '{}', $1, $1, 'org_1', 'a_two', 1)`,
    [now],
    "runs_instance_fkey",
  );
  await rejects("UPDATE public.runs SET instance_id = NULL WHERE id = 'run_active'", [], "runs_active_has_instance");
  await pool.query("UPDATE public.runs SET instance_id = NULL WHERE id = 'run_completed'");
  await pool.query("UPDATE public.runs SET instance_id = 'a_one' WHERE id = 'run_completed'");
});

test("an instance cannot sit on another machine than its agent's, nor take a taken slot", async () => {
  await assert.rejects(
    withTransaction(pool, (client) =>
      insertInstance(client, { id: newInstanceId(), agentId: "a_one", ordinal: 2, machineId: "mach_2", machineSlot: 0, state: "ready" }, new Date()),
    ),
    (error: { constraint?: string }) => error.constraint === "agent_instances_placement_fkey",
  );
  await assert.rejects(
    withTransaction(pool, (client) =>
      insertInstance(client, { id: newInstanceId(), agentId: "a_one", ordinal: 2, machineId: "mach_1", machineSlot: 3, state: "ready" }, new Date()),
    ),
    (error: { constraint?: string }) => error.constraint === "agent_instances_slot_key",
  );
  await rejects(
    `INSERT INTO public.agent_instances (id, org_id, agent_id, ordinal, machine_id, machine_slot, state, created_at)
     VALUES ('inst_x', 'org_1', 'a_one', 1, 'mach_1', 9, 'ready', $1)`,
    [now],
    "agent_instances_primary",
  );
});

test("a second instance holds its own runs, is protected, and goes with its agent", async () => {
  const second = newInstanceId();
  await insertInstance(pool, { id: second, agentId: "a_one", ordinal: 2, machineId: "mach_1", machineSlot: 5, state: "ready" }, new Date());
  await pool.query(
    `INSERT INTO public.runs (id, agent_id, status, config_snapshot, created_at, updated_at, org_id, instance_id, instance_ordinal)
     VALUES ('run_second', 'a_one', 'active', '{}', $1, $1, 'org_1', $2, 2)`,
    [now, second],
  );
  const homes = await protectedHomes(pool, [{ machineId: "mach_1", instanceId: second }]);
  assert.deepEqual(
    homes.map((home) => `${home.machineId}/${home.folder}/${home.reason}`).sort(),
    ["mach_1/a_one/instance", "mach_1/a_two/instance", `mach_1/${second}/instance`, `mach_1/.staging-${second}/staging`].sort(),
  );
  await pool.query(
    `INSERT INTO public.agent_moves (agent_id, from_machine_id, to_machine_id, worker, created_at) VALUES ('a_two', 'mach_1', 'mach_2', '{}', $1)`,
    [now],
  );
  const moving = await protectedHomes(pool);
  assert.ok(moving.some((home) => home.machineId === "mach_2" && home.folder === "a_two" && home.reason === "moving"));
  await rejects("DELETE FROM public.machines WHERE id = 'mach_2'", [], "agent_moves_to_machine_fkey");

  await pool.query("DELETE FROM public.agents WHERE id = 'a_one'");
  assert.equal((await pool.query("SELECT 1 FROM public.agent_instances WHERE agent_id = 'a_one'")).rowCount, 0);
  assert.equal((await pool.query("SELECT 1 FROM public.runs WHERE agent_id = 'a_one'")).rowCount, 0);
  await pool.query("DELETE FROM public.orgs WHERE id = 'org_1'").catch(() => undefined);
  await pool.query("DELETE FROM public.guilds WHERE id = 'guild_1'");
  assert.equal((await pool.query("SELECT 1 FROM public.agent_instances")).rowCount, 0);
  assert.equal((await pool.query("SELECT 1 FROM public.agent_moves")).rowCount, 0);
});
