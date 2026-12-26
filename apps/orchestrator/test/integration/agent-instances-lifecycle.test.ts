import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Database } from "../../src/db/client.js";
import { getAgent } from "../../src/db/agents.js";
import { insertGuild } from "../../src/db/guilds.js";
import {
  finishAgentMove,
  insertInstance,
  listAgentMoves,
  listDeletingAgents,
  listInstances,
  markAgentDeleting,
  newInstanceId,
  protectedHomes,
  setInstanceState,
} from "../../src/db/instances.js";
import { deleteMachine, insertMachine, listMachineSlots } from "../../src/db/machines.js";
import { MachineError, type MachineInput } from "../../src/machines/index.js";
import { moveAgent } from "../../src/machines/placement.js";
import { connect } from "../../src/seed/connect.js";
import { addTestAgent } from "../helpers/agents.js";
import { agentConfig } from "../helpers/generation.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// Phase 4 of agent instances: a move takes every instance of the agent, the database first, and
// records itself so boot can finish it; a deletion records its intent before any home goes.

const dbName = uniqueDbName("agent_platform_instance_lifecycle");
const AGENT = "a_lifecycle";
const WORKER = { provider: "local", id: "local/tmp" };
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
    { id: newInstanceId(), agentId: AGENT, ordinal: 2, machineId: source, machineSlot: primary.machine_slot + 5, state: "ready" },
    now,
  );
  target = (await insertMachine(database.pool, "org_home", MACHINE, now)).id;
});

after(async () => {
  await database?.close();
  await dropIsolatedDatabase(dbName);
});

test("a move seats every instance on the target in slots of its own, moving, and records itself", async () => {
  const moved = await moveAgent(database.pool, AGENT, target, { worker: WORKER });
  assert.ok(moved);
  assert.equal(moved.to.machineId, target);
  const instances = await listInstances(database.pool, AGENT);
  assert.equal(instances.length, 2);
  assert.ok(instances.every((instance) => instance.machine_id === target && instance.state === "moving"));
  assert.equal(new Set(instances.map((instance) => instance.machine_slot)).size, 2, "no slot is taken twice");
  assert.deepEqual(await listMachineSlots(database.pool, source), [], "the source slots are free");
  assert.deepEqual(await listAgentMoves(database.pool), [
    { agentId: AGENT, fromMachineId: source, toMachineId: target, worker: WORKER },
  ]);

  // Both homes are protected under both machines while the move is under way.
  const homes = await protectedHomes(database.pool);
  for (const instance of instances) {
    for (const machineId of [source, target]) {
      assert.ok(homes.some((home) => home.machineId === machineId && home.folder === instance.id), `${machineId}/${instance.id}`);
    }
  }

  // Neither machine can be deleted during the move.
  for (const machineId of [source, target]) {
    await assert.rejects(deleteMachine(database.pool, machineId), /foreign key|violates/);
  }

  // A placement on the target during the move takes none of its slots: the instances' rows hold them.
  const taken = await listMachineSlots(database.pool, target);
  assert.deepEqual([...taken].sort(), instances.map((instance) => instance.machine_slot).sort());

  // A claim reads the instance as not ready until the move ends.
  assert.equal((await getAgent(database.pool, AGENT))?.instance_state, "moving");
  await finishAgentMove(database.pool, AGENT);
  assert.deepEqual(await listAgentMoves(database.pool), []);
  assert.ok((await listInstances(database.pool, AGENT)).every((instance) => instance.state === "ready"));
  assert.equal((await getAgent(database.pool, AGENT))?.machine_id, target);
});

test("a move refused for want of slots leaves every row where it was", async () => {
  const before = await listInstances(database.pool, AGENT);
  await assert.rejects(moveAgent(database.pool, AGENT, source, { worker: WORKER, maxAgentsPerMachine: 1 }), /full/);
  assert.deepEqual(await listInstances(database.pool, AGENT), before);
  assert.deepEqual(await listAgentMoves(database.pool), []);
});

test("a move under the placement lock is refused while an instance is removing or provisioning", async () => {
  const instances = await listInstances(database.pool, AGENT);
  const sibling = instances.find((instance) => instance.id !== AGENT);
  assert.ok(sibling);
  for (const state of ["removing", "provisioning"] as const) {
    await setInstanceState(database.pool, sibling.id, state);
    const before = await listInstances(database.pool, AGENT);
    await assert.rejects(moveAgent(database.pool, AGENT, source, { worker: WORKER }), (error: unknown) =>
      error instanceof MachineError && error.status === 409 && error.message.includes(`is ${state}`));
    assert.deepEqual(await listInstances(database.pool, AGENT), before, "no row moves or changes state");
    assert.deepEqual(await listAgentMoves(database.pool), []);
  }
  await setInstanceState(database.pool, sibling.id, "ready");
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
