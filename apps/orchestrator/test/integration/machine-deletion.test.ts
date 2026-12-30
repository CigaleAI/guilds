import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { insertGuild } from "../../src/db/guilds.js";
import { insertInstance, listInstances, newInstanceId } from "../../src/db/instances.js";
import { getMembership } from "../../src/db/orgs.js";
import type { Queryable } from "../../src/db/pg.js";
import { deleteRuntime, saveRuntime } from "../../src/db/runtimes.js";
import { assignMachine } from "../../src/machines/placement.js";
import { createMachine, removeMachine, type MachineMember, type MachineServices } from "../../src/machines/service.js";
import { OPEN_POLICY } from "../../src/policy/index.js";
import { connect } from "../../src/seed/connect.js";
import { addTestAgent } from "../helpers/agents.js";
import { agentConfig } from "../helpers/generation.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

type Fixture = { db: Queryable; services: MachineServices; member: MachineMember };

/** Two agents of a guild the member sees, `ada` and `bob`, and one of a private guild they do not, `eve`. */
async function organisation(t: TestContext): Promise<Fixture> {
  const name = uniqueDbName("machine_deletion");
  const database = await connect(await createIsolatedDatabase(name));
  t.after(async () => {
    await database.close();
    await dropIsolatedDatabase(name);
  });
  const db = database.pool;
  const now = new Date();
  await insertGuild(db, { guildId: "guild_open", name: "open", orgId: "org_home" }, now);
  await insertGuild(db, { guildId: "guild_vault", name: "vault", orgId: "org_home", visibility: "private" }, now);
  for (const [agentId, guildId] of [["ada", "guild_open"], ["bob", "guild_open"], ["eve", "guild_vault"]] as const) {
    await addTestAgent(db, "org_home", { agentId, guildId, name: agentId, config: agentConfig() }, now);
  }
  const membership = await getMembership(db, "org_home", "user_operator");
  assert.ok(membership);
  return { db, services: { db, containers: null, policy: OPEN_POLICY }, member: { membership, userId: "user_operator" } };
}

test("a machine agents depend on is not deleted, and the refusal names each cause and its agents", async (t) => {
  const { db, services, member } = await organisation(t);
  const [first] = await listInstances(db, "ada");
  assert.ok(first);
  const source = first.machine_id;
  const target = (await createMachine(services, member, { name: "target" })).id;
  const third = (await createMachine(services, member, { name: "third" })).id;
  const refusal = async (machineId: string): Promise<string> => {
    const error = await removeMachine(services, member, machineId).then(() => null, (failure: Error) => failure);
    assert.ok(error, "the machine was deleted");
    return error.message;
  };

  assert.match(await refusal(source), /^machine \S+ has agents on it \(ada, bob, 1 in guilds you cannot see\): move or delete them first$/);

  await assignMachine(db, "ada", target);
  await assignMachine(db, "eve", target);
  assert.match(
    await refusal(source),
    /^machine \S+ has agents on it \(bob\): move or delete them first; and stores the homes of agents now on another machine \(ada, 1 in guilds you cannot see\): it can be deleted once they are deleted$/,
  );

  // A container keeps the pool of the machine it started on after its agent changed machine.
  const instance = { id: newInstanceId(), agentId: "ada", ordinal: 2, machineId: target, state: "ready" as const };
  await insertInstance(db, instance, new Date());
  await saveRuntime(db, { instance_id: instance.id, machine_id: third, state: "running", creation: "c_1" });
  assert.equal(
    await refusal(third),
    "machine third still runs containers of agents now on another machine (ada): it can be deleted once those containers have stopped",
  );
  await deleteRuntime(db, instance.id);
  await removeMachine(services, member, third);
});
