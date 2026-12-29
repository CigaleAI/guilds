import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Database } from "../../src/db/client.js";
import { getAgent } from "../../src/db/agents.js";
import { insertGuild } from "../../src/db/guilds.js";
import {
  insertInstance,
  listDeletingAgents,
  listInstances,
  markAgentDeleting,
  newInstanceId,
  protectedHomes,
  setInstanceState,
  setInstanceWorkspaceMib,
} from "../../src/db/instances.js";
import { countMachineInstances, deleteMachine, getMachine, insertMachine, machineHoldsInstances } from "../../src/db/machines.js";
import type { MachineInput } from "../../src/machines/index.js";
import { assignMachine } from "../../src/machines/placement.js";
import { connect } from "../../src/seed/connect.js";
import { addTestAgent } from "../helpers/agents.js";
import { agentConfig } from "../helpers/generation.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// Phase 4 of agent instances: a change of machine takes every instance of the
// agent and moves no home; a deletion records its intent before any home goes.

const dbName = uniqueDbName("agent_platform_instance_lifecycle");
const AGENT = "a_lifecycle";
const MACHINE: MachineInput = { name: "lifecycle-target", box: "standard", cpu: null, memory_mib: null, max_workspace_mib: 4096 };
let database: Database;
let source: string;
let target: string;

before(async () => {
  database = await connect(await createIsolatedDatabase(dbName));
  const now = new Date();
  await insertGuild(database.pool, { guildId: "guild_lifecycle", name: "lifecycle", orgId: "org_home" }, now);
  await addTestAgent(
    database.pool,
    "org_home",
    { agentId: AGENT, guildId: "guild_lifecycle", name: "mover", config: agentConfig() },
    now,
  );
  const primary = await getAgent(database.pool, AGENT);
  assert.ok(primary);
  source = primary.machine_id;
  await insertInstance(
    database.pool,
    { id: newInstanceId(), agentId: AGENT, ordinal: 2, machineId: source, state: "ready" },
    now,
  );
  target = (await insertMachine(database.pool, "org_home", MACHINE, now)).id;
});

after(async () => {
  await database?.close();
  await dropIsolatedDatabase(dbName);
});

test("a change of machine takes every instance, in any state, and leaves each home where it is", async () => {
  const sibling = (await listInstances(database.pool, AGENT)).find((instance) => instance.id !== AGENT);
  assert.ok(sibling);
  await setInstanceState(database.pool, sibling.id, "removing");
  assert.equal(await assignMachine(database.pool, AGENT, target), true);
  await setInstanceState(database.pool, sibling.id, "ready");
  const instances = await listInstances(database.pool, AGENT);
  assert.deepEqual(instances.map((instance) => [instance.machine_id, instance.home_machine_id]), [[target, source], [target, source]]);
  assert.equal(await countMachineInstances(database.pool, source), 0, "the machine it left has room for others");
  assert.equal(await countMachineInstances(database.pool, target), 2);
  const homes = await protectedHomes(database.pool);
  for (const instance of instances) {
    assert.deepEqual(homes.filter((home) => home.folder === instance.id).map((home) => home.machineId), [source]);
  }

  // The machine that stores the homes stays while it does.
  assert.equal(await machineHoldsInstances(database.pool, source), true);
  await assert.rejects(deleteMachine(database.pool, source), /foreign key|violates/);

  // A new instance's home goes beside the primary's.
  const third = newInstanceId();
  await insertInstance(database.pool, { id: third, agentId: AGENT, ordinal: 3, machineId: target, state: "ready" }, new Date());
  assert.equal((await listInstances(database.pool, AGENT)).at(-1)?.home_machine_id, source);
  await database.pool.query("DELETE FROM agent_instances WHERE id = $1", [third]);
});

test("a machine uses the disk its instances were measured at, and none before the first measure", async () => {
  assert.equal((await getMachine(database.pool, "org_home", target))?.workspace_mib, null);
  const [primary, sibling] = await listInstances(database.pool, AGENT);
  assert.ok(primary && sibling);
  await setInstanceWorkspaceMib(database.pool, primary.id, 120);
  await setInstanceWorkspaceMib(database.pool, sibling.id, 30);
  assert.equal((await getMachine(database.pool, "org_home", target))?.workspace_mib, 150);
  assert.equal((await getAgent(database.pool, AGENT))?.machine_workspace_mib, 150);
});

test("a change of machine onto one its instances would overfill leaves every row where it was", async () => {
  const before = await listInstances(database.pool, AGENT);
  await assert.rejects(assignMachine(database.pool, AGENT, source, { maxAgentsPerMachine: 1 }), /full/);
  assert.deepEqual(await listInstances(database.pool, AGENT), before);
  assert.equal(await assignMachine(database.pool, "a_missing", source), false);
});

test("a deletion is recorded once, read by the claim, and listed for boot", async () => {
  assert.equal(await markAgentDeleting(database.pool, AGENT), true);
  const first = (await getAgent(database.pool, AGENT))?.deleting_at;
  assert.ok(first);
  assert.equal(await markAgentDeleting(database.pool, AGENT, new Date(Date.now() + 60_000)), true);
  assert.equal(String((await getAgent(database.pool, AGENT))?.deleting_at), String(first), "the first intent stands");
  assert.deepEqual(await listDeletingAgents(database.pool), [AGENT]);
  assert.equal(await markAgentDeleting(database.pool, "a_missing"), false);
});
