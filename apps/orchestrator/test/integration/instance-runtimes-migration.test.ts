import assert from "node:assert/strict";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";
import { applyMigrations, createPool } from "../../src/db/client.js";
import { installId } from "../../src/db/install.js";
import { listInstances, protectedHomes } from "../../src/db/instances.js";
import { getMachine } from "../../src/db/machines.js";
import { listRuntimes } from "../../src/db/runtimes.js";
import { orchestratorRoot } from "../../src/lib/paths.js";
import { reportPoolError } from "../../src/observability/runtime.js";
import { tempDir } from "../helpers/env.js";
import { agentConfig } from "../helpers/generation.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// Migrations 0042 and 0043 give each instance a container of its own: every home is recorded where
// it is stored, and an instance takes no slot of its machine. 0045 names the install,
// and 0046 retires the containers that had a process ended for memory.

const now = new Date().toISOString();
const opened: Array<{ name: string; pool: Pool }> = [];

afterEach(async () => {
  for (const { name, pool } of opened.splice(0)) {
    await pool.end();
    await dropIsolatedDatabase(name);
  }
});

/** The migrations up to, and without, `tag`. */
function chainBefore(tag: string): string {
  const folder = path.join(tempDir("migrations-"), "drizzle");
  cpSync(path.join(orchestratorRoot(import.meta.url), "drizzle"), folder, { recursive: true });
  const journalPath = path.join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  journal.entries = journal.entries.slice(0, journal.entries.findIndex((entry) => entry.tag === tag));
  writeFileSync(journalPath, JSON.stringify(journal));
  return folder;
}

async function migrateBefore(pool: Pool, tag: string): Promise<void> {
  await migrate(drizzle(pool), {
    migrationsFolder: chainBefore(tag),
    migrationsSchema: "public",
    migrationsTable: "__drizzle_migrations",
  });
}

/** A database before 0042: agent a_one with two instances on mach_1, a_two on mach_2. */
async function databaseBefore(): Promise<Pool> {
  const name = uniqueDbName("agent_platform_instance_runtimes");
  const pool = await createPool(await createIsolatedDatabase(name), reportPoolError);
  opened.push({ name, pool });
  await migrateBefore(pool, "0042_instance_runtimes");
  await pool.query("INSERT INTO public.orgs (id, name, slug, created_at, updated_at) VALUES ('org_1', 'Org', 'org', $1, $1)", [now]);
  await pool.query("INSERT INTO public.guilds (id, name, org_id, created_at, updated_at) VALUES ('guild_1', 'g', 'org_1', $1, $1)", [now]);
  for (const machine of ["mach_1", "mach_2"]) {
    await pool.query(
      "INSERT INTO public.machines (id, org_id, name, box, workspace_mib, created_at, updated_at) VALUES ($1, 'org_1', $1, 'standard', 900, $2, $2)",
      [machine, now],
    );
  }
  for (const [agent, machine] of [["a_one", "mach_1"], ["a_two", "mach_2"]]) {
    await pool.query(
      `INSERT INTO public.agents (id, guild_id, name, config, created_at, updated_at, org_id, task, task_hash, task_updated_at, machine_id)
       VALUES ($1, 'guild_1', $1, $2, $3, $3, 'org_1', '', '', $3, $4)`,
      [agent, JSON.stringify(agentConfig()), now, machine],
    );
  }
  for (const [id, agent, ordinal, machine, slot, mib] of [
    ["a_one", "a_one", 1, "mach_1", 0, 120], ["inst_2", "a_one", 2, "mach_1", 5, 30], ["a_two", "a_two", 1, "mach_2", 0, null],
  ]) {
    await pool.query(
      `INSERT INTO public.agent_instances (id, org_id, agent_id, ordinal, machine_id, machine_slot, state, workspace_mib, created_at)
       VALUES ($1, 'org_1', $2, $3, $4, $5, 'ready', $6, $7)`,
      [id, agent, ordinal, machine, slot, mib, now],
    );
  }
  return pool;
}

test("every home stays reachable where it is stored, and every instance starts out stopped", async () => {
  const pool = await databaseBefore();
  await applyMigrations(pool);
  const instances = [...await listInstances(pool, "a_one"), ...await listInstances(pool, "a_two")];
  assert.deepEqual(
    instances.map((instance) => [instance.id, instance.machine_id, instance.home_machine_id]),
    [["a_one", "mach_1", "mach_1"], ["inst_2", "mach_1", "mach_1"], ["a_two", "mach_2", "mach_2"]],
  );
  assert.deepEqual(
    (await protectedHomes(pool)).map((home) => `${home.machineId}/${home.folder}`).sort(),
    ["mach_1/a_one", "mach_1/inst_2", "mach_2/a_two"],
  );
  assert.deepEqual(await listRuntimes(pool), []);
});

test("a machine's used disk becomes the sum of its instances' sizes", async () => {
  const pool = await databaseBefore();
  await applyMigrations(pool);
  assert.equal((await getMachine(pool, "org_1", "mach_1"))?.workspace_mib, 150);
  assert.equal((await getMachine(pool, "org_1", "mach_2"))?.workspace_mib, null, "none of its instances was measured");
});

test("an agent cut off while it moved stops the upgrade, with nothing changed", async () => {
  const pool = await databaseBefore();
  await pool.query(
    `INSERT INTO public.agent_moves (agent_id, from_machine_id, to_machine_id, worker, created_at) VALUES ('a_one', 'mach_1', 'mach_2', '{}', $1)`,
    [now],
  );
  await assert.rejects(applyMigrations(pool), (error: Error) => /still moving between machines/.test(String(error.cause)));
  const slots = await pool.query("SELECT machine_slot FROM public.agent_instances ORDER BY machine_id, machine_slot");
  assert.deepEqual(slots.rows.map((row) => row.machine_slot), [0, 5, 0]);
});

test("a container that had a process ended for memory comes out retired, and no other", async () => {
  const pool = await databaseBefore();
  await migrateBefore(pool, "0046_runtime_retired");
  await pool.query(
    `INSERT INTO public.instance_runtimes (instance_id, machine_id, state, creation, memory_kills)
     VALUES ('a_one', 'mach_1', 'running', 'rt_1', 2), ('a_two', 'mach_2', 'running', 'rt_2', 0)`,
  );
  await applyMigrations(pool);
  const rows = await listRuntimes(pool);
  assert.deepEqual(rows.map((row) => [row.instance_id, row.retired]).sort(), [["a_one", true], ["a_two", false]]);
});

test("an install keeps the id its first start wrote, however many starts there are", async () => {
  const pool = await databaseBefore();
  await applyMigrations(pool);
  const [first, second] = await Promise.all([installId(pool), installId(pool)]);
  assert.match(first, /^[A-Za-z0-9_.-]{1,63}$/, "it is a label value");
  assert.deepEqual([second, await installId(pool)], [first, first]);
});
