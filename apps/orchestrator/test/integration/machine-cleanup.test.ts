import assert from "node:assert/strict";
import { test } from "node:test";
import { claimCleanup, finishCleanup, pendingCleanupIds, type CleanupTarget } from "../../src/db/machine-cleanup.js";
import { getMachine } from "../../src/db/machines.js";
import { getMembership } from "../../src/db/orgs.js";
import { processCleanup } from "../../src/machines/cleanup.js";
import { createMachine, removeMachine } from "../../src/machines/service.js";
import { OPEN_POLICY } from "../../src/policy/index.js";
import { SandboxError } from "../../src/sandbox/sdk.js";
import type { WorkerCleanup } from "../../src/sandbox/workspace.js";
import { connect } from "../../src/seed/connect.js";
import { tempDir } from "../helpers/env.js";
import { FakeDB, FakeSandboxes, makeLoop } from "../helpers/generation.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

test("machine deletion captures its worker atomically and retries only that generation after a restart", async (t) => {
  const name = uniqueDbName("delete_machine");
  const url = await createIsolatedDatabase(name);
  let database = await connect(url);
  t.after(async () => {
    await database.close();
    await dropIsolatedDatabase(name);
  });
  const db = database.pool;
  const membership = await getMembership(db, "org_home", "user_operator");
  assert.ok(membership);
  const member = { membership, userId: "user_operator" };
  const identity = { hostId: "west", volume: "original", generation: "one" };
  let available = false;
  const calls: CleanupTarget[] = [];
  const cleanup: WorkerCleanup = {
    async capture(client, orgId, machineId) {
      assert.ok("release" in client);
      assert.ok(await getMachine(client, orgId, machineId));
      if (!available) throw new SandboxError("placement unknown");
      return identity;
    },
    async destroy(target) {
      calls.push(target);
      throw new SandboxError("offline");
    },
  };
  const provider = Object.assign(new FakeSandboxes(), { cleanup });
  const containers = makeLoop(new FakeDB({}), {}, tempDir("cleanup-"), provider).machines;
  const services = { db, containers, policy: OPEN_POLICY };
  const machine = await createMachine(services, member, { name: "spare" });
  await assert.rejects(removeMachine(services, member, machine.id), /placement unknown/);
  assert.ok(await getMachine(db, membership.id, machine.id));
  assert.equal((await pendingCleanupIds(db)).size, 0);
  available = true;
  await removeMachine(services, member, machine.id);
  const expected = { ...identity, machineId: machine.id, orgId: membership.id };
  assert.deepEqual(calls, [expected]);
  assert.equal(await getMachine(db, membership.id, machine.id), null);
  await assert.rejects(removeMachine(services, member, machine.id), /machine not found/);
  await database.close();
  database = await connect(url);
  const restarted = database.pool;
  assert.ok((await pendingCleanupIds(restarted)).has(machine.id));
  const expire = () => restarted.query("UPDATE machine_cleanup SET retry_at = now() WHERE machine_id = $1", [machine.id]);
  await expire();
  const lease = await claimCleanup(restarted);
  assert.deepEqual(lease?.target, expected);
  assert.equal(await claimCleanup(restarted), null);
  await expire();
  const retry = {
    async deleteMachine(target: CleanupTarget) {
      await finishCleanup(restarted, machine.id, lease!.attempt, true);
      assert.ok((await pendingCleanupIds(restarted)).has(machine.id));
      calls.push(target);
    },
  };
  await Promise.all([processCleanup(restarted, retry), processCleanup(restarted, retry)]);
  assert.deepEqual(calls, [expected, expected]);
  assert.equal((await pendingCleanupIds(restarted)).size, 0);
});
