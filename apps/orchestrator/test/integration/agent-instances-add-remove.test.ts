import assert from "node:assert/strict";
import { QUIET_HOMES } from "../helpers/containers.js";
import { captureLogLines } from "../helpers/log-lines.js";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { AdmissionCoordinator } from "../../src/admission/coordinator.js";
import type { Database } from "../../src/db/client.js";
import { getAgent } from "../../src/db/agents.js";
import { insertGuild } from "../../src/db/guilds.js";
import { insertMachine } from "../../src/db/machines.js";
import { insertOrg } from "../../src/db/orgs.js";
import { addInstance, getInstance, listInstances, setInstanceState } from "../../src/db/instances.js";
import { reopenRun } from "../../src/db/runs.js";
import { createRun, getRun } from "../../src/db/runs.js";
import { ActiveGenerations, activeGenerationsDatabase } from "../../src/generation/active-generations.js";
import { RunRequestError } from "../../src/generation/errors.js";
import { InstanceLifecycle, instanceLifecycleDatabase } from "../../src/generation/instance-lifecycle.js";
import { InstanceRuntimes, instanceRuntimesDatabase } from "../../src/generation/runtimes.js";
import { AgentMachines, agentMachinesDatabase, type GenerationSandboxes } from "../../src/generation/machines.js";
import type { InstanceId } from "../../src/lib/instance-ids.js";
import { OPEN_POLICY } from "../../src/policy/index.js";
import { SandboxError } from "../../src/sandbox/sdk.js";
import { MountedWorkspace } from "../../src/sandbox/workspace.js";
import { connect } from "../../src/seed/connect.js";
import { addTestAgent } from "../helpers/agents.js";
import { tempDir } from "../helpers/env.js";
import { agentConfig, FakeSandboxes, runSnapshot } from "../helpers/generation.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// Phase 4 of agent instances: adding and removing an instance, and finishing either at boot, on a
// mounted workspace and on a provider with storage of its own.

const dbName = uniqueDbName("agent_platform_instance_add_remove");
const CAPS = { maxInstancesPerAgent: 3, maxPerMachine: null };
let database: Database;
let agentCount = 0;

before(async () => {
  database = await connect(await createIsolatedDatabase(dbName));
  await insertGuild(database.pool, { guildId: "guild_ar", name: "add-remove", orgId: "org_home" }, new Date());
});

after(async () => {
  await database?.close();
  await dropIsolatedDatabase(dbName);
});

/** A fresh agent, and a lifecycle over the real database with its homes under a temporary root. */
async function setup(remote: boolean, place: { orgId: string; guildId: string } = { orgId: "org_home", guildId: "guild_ar" }) {
  agentCount += 1;
  const agentId = `a_ar_${agentCount}`;
  await addTestAgent(database.pool, place.orgId, { agentId, guildId: place.guildId, name: `ar-${agentCount}`, config: agentConfig() }, new Date());
  const root = tempDir("guilds-instances-");
  class Worker extends MountedWorkspace {
    constructor(id: string) {
      super(root, id, { hostId: "west", volume: "disk", generation: "1" });
    }
  }
  const sandboxes = remote
    ? Object.assign(new FakeSandboxes(), { workspace: async (id: string) => new Worker(id) })
    : new FakeSandboxes();
  const machineId = (await getAgent(database.pool, agentId))?.machine_id ?? "";
  const generations = new ActiveGenerations(activeGenerationsDatabase(database.pool), new AdmissionCoordinator(), OPEN_POLICY);
  const containers = sandboxes as unknown as GenerationSandboxes;
  const runtimes = new InstanceRuntimes({ db: instanceRuntimesDatabase(database.pool), sandboxes: containers, generations, homes: QUIET_HOMES }, 0);
  const machines = new AgentMachines({
    db: agentMachinesDatabase(database.pool), sandboxes: containers, workspaceRoot: root, generations, runtimes,
  });
  const db = { ...instanceLifecycleDatabase(database.pool), getAgent: (id: string) => getAgent(database.pool, id) };
  const lifecycle = new InstanceLifecycle({ db, machines, generations, runtimes });
  const home = (id: string) => path.join(root, machineId, id);
  /** Starts the container of one instance of the agent. */
  const start = async (instanceId: InstanceId): Promise<void> => {
    const agent = await getAgent(database.pool, agentId, instanceId);
    assert.ok(agent);
    await runtimes.start(agent);
  };
  return { agentId, root, sandboxes, generations, runtimes, machines, lifecycle, home, start };
}

function newRun(runId: string, agentId: string, instanceId: InstanceId) {
  return {
    runId, agentId, instanceId,
    configSnapshot: runSnapshot(agentConfig()),
    systemContent: "system", promptContent: "prompt", userContent: null,
    systemPromptHash: "system", agentPromptHash: "prompt", memoryPromptHash: "memory",
  };
}

const refusal = (status: number, pattern: RegExp) => (error: unknown) =>
  error instanceof RunRequestError && error.status === status && pattern.test(error.message);

for (const remote of [false, true]) {
  const where = remote ? "a remote workspace" : "a mounted workspace";

  test(`an added instance gets an empty home, ready; a repeat at its ordinal adds none, on ${where}`, async () => {
    const { agentId, lifecycle, home } = await setup(remote);
    const added = await lifecycle.add(agentId, 2, CAPS);
    assert.equal(added.state, "ready");
    assert.ok(existsSync(home(added.id)));
    await assert.rejects(lifecycle.add(agentId, 2, CAPS), refusal(409, /ordinal is taken/));
    await assert.rejects(lifecycle.add(agentId, 3, { ...CAPS, maxInstancesPerAgent: 2 }), refusal(409, /as many instances/));
    await assert.rejects(lifecycle.add(agentId, 1, CAPS), refusal(422, /ordinal/));
    const instances = await listInstances(database.pool, agentId);
    assert.deepEqual(instances.map((instance) => [instance.ordinal, instance.state]), [[1, "ready"], [2, "ready"]]);
  });

  test(`a removal detaches runs, cancels wake-ups, pauses routines, then goes, on ${where}`, async () => {
    const { agentId, lifecycle, home, sandboxes, start } = await setup(remote);
    const added = await lifecycle.add(agentId, 2, CAPS);
    writeFileSync(path.join(home(added.id), "kept.txt"), "x");
    mkdirSync(home(agentId), { recursive: true });
    await createRun(database.pool, newRun(`r_${agentId}_active`, agentId, added.id), new Date());
    await createRun(database.pool, newRun(`r_${agentId}_primary`, agentId, agentId as InstanceId), new Date());
    const now = new Date().toISOString();
    await database.pool.query(
      `INSERT INTO run_wakes (id, run_id, agent_id, due_at, state, set_tool_call_id, created_at) VALUES ($1, $2, $3, $4, 'pending', 'tc', $4)`,
      [`wk_${agentId}`, `r_${agentId}_active`, agentId, now],
    );
    await database.pool.query(
      `INSERT INTO schedules (id, agent_id, instruction, next_run_at, created_at, updated_at, cron, instance_id) VALUES ($1, $2, 'x', $3, $3, $3, '0 9 * * *', $4)`,
      [`sch_${agentId}`, agentId, now, added.id],
    );
    await assert.rejects(lifecycle.remove(agentId, agentId), refusal(409, /primary/));

    await start(agentId as InstanceId);
    await start(added.id);
    await lifecycle.remove(agentId, added.id);
    assert.equal(await getInstance(database.pool, agentId, added.id), null);
    assert.equal(existsSync(home(added.id)), false);
    assert.ok(existsSync(home(agentId)), "the primary's home stays");
    assert.deepEqual(sandboxes.running, [agentId], "only the removed instance's container goes");
    const run = await getRun(database.pool, `r_${agentId}_active`);
    assert.deepEqual([run?.status, run?.instance_id, run?.instance_ordinal], ["completed", null, 2]);
    assert.equal((await getRun(database.pool, `r_${agentId}_primary`))?.status, "active", "the primary's run is untouched");
    const wake = await database.pool.query(`SELECT state, cancel_reason FROM run_wakes WHERE id = $1`, [`wk_${agentId}`]);
    assert.deepEqual(wake.rows[0], { state: "cancelled", cancel_reason: "instance_removed" });
    const schedule = await database.pool.query(
      `SELECT paused, paused_reason, paused_instance_id, instance_id FROM schedules WHERE id = $1`,
      [`sch_${agentId}`],
    );
    assert.deepEqual(schedule.rows[0], { paused: true, paused_reason: "instance_removed", paused_instance_id: added.id, instance_id: null });

    // Resume of the detached run is refused in the write itself.
    await reopenRun(database.pool, `r_${agentId}_active`, new Date());
    assert.equal((await getRun(database.pool, `r_${agentId}_active`))?.status, "completed");
    await assert.rejects(lifecycle.remove(agentId, added.id), refusal(404, /not found/), "a repeat is 404");

    // An instance re-added at the same ordinal is a new instance with a new, empty home.
    const again = await lifecycle.add(agentId, 2, CAPS);
    assert.notEqual(again.id, added.id);
    assert.equal(existsSync(path.join(home(again.id), "kept.txt")), false);
  });

  test(`a removal is refused while the instance generates or has a video under way, on ${where}`, async () => {
    const { agentId, lifecycle, generations } = await setup(remote);
    const added = await lifecycle.add(agentId, 2, CAPS);
    const runId = `r_${agentId}_video`;
    await createRun(database.pool, newRun(runId, agentId, added.id), new Date());
    await database.pool.query(
      `INSERT INTO video_jobs (id, run_id, agent_id, model, polling_url, prompt, home_path, state, set_tool_call_id, created_at)
       VALUES ($1, $2, $3, 'm', 'u', 'p', 'h', 'pending', 'tc', now())`,
      [`vid_${agentId}`, runId, agentId],
    );
    await assert.rejects(lifecycle.remove(agentId, added.id), refusal(409, /video/));
    assert.equal((await getInstance(database.pool, agentId, added.id))?.state, "ready");
    assert.equal((await getRun(database.pool, runId))?.status, "active");
    await database.pool.query(`UPDATE video_jobs SET state = 'dropped', settled_at = now(), closed_at = now() WHERE id = $1`, [`vid_${agentId}`]);
    generations.holdInstance(added.id);
    await assert.rejects(lifecycle.remove(agentId, added.id), refusal(409, /held/));
    generations.releaseInstance(added.id);
    const removed = await captureLogLines(() => lifecycle.remove(agentId, added.id));
    assert.deepEqual(
      removed.filter((line) => line.operation === "instance.remove").map((line) => [line.agent_id, line.instance_id]),
      [[agentId, added.id]],
      "the detach is logged by instance id",
    );
  });

  test(`boot discards a provisioning instance and finishes a removing one, keeping the others, on ${where}`, async () => {
    const { agentId, lifecycle, home } = await setup(remote);
    const kept = await lifecycle.add(agentId, 2, CAPS);
    // Cut off after the row was inserted, before the home was made or marked ready.
    const provisioning = await addInstance(database.pool, { agentId, ordinal: 3, caps: CAPS });
    assert.ok("instance" in provisioning);
    mkdirSync(home(provisioning.instance.id), { recursive: true });
    const unfinished = await captureLogLines(() => lifecycle.resumeAll());
    assert.deepEqual(
      unfinished.filter((line) => line.operation === "instance.provisioning").map((line) => [line.agent_id, line.instance_id, line.message]),
      [[agentId, provisioning.instance.id, "instance left provisioning is finished at boot"]],
      "provisioning left unfinished is logged by instance id",
    );
    assert.equal(await getInstance(database.pool, agentId, provisioning.instance.id), null);
    assert.equal(existsSync(home(provisioning.instance.id)), false);

    // Cut off after the detach, before the home went.
    writeFileSync(path.join(home(kept.id), "file"), "x");
    const removing = await lifecycle.add(agentId, 3, CAPS);
    mkdirSync(home(removing.id), { recursive: true });
    await setInstanceState(database.pool, removing.id, "removing");
    await lifecycle.resumeAll();
    assert.equal(await getInstance(database.pool, agentId, removing.id), null);
    assert.equal(existsSync(home(removing.id)), false);
    assert.equal((await getInstance(database.pool, agentId, kept.id))?.state, "ready", "an unrelated instance stays");
    assert.ok(existsSync(path.join(home(kept.id), "file")));
    assert.ok(await getInstance(database.pool, agentId, agentId), "the primary stays");
  });

  test(`a boot that cannot read an unfinished instance's host leaves it, asking nothing of the host, on ${where}`, async (t) => {
    const { agentId, lifecycle, home, sandboxes, runtimes } = await setup(remote);
    const removing = await lifecycle.add(agentId, 2, CAPS);
    await setInstanceState(database.pool, removing.id, "removing");
    sandboxes.unreadMachines = [removing.home_machine_id];
    const stops = t.mock.method(sandboxes, "destroy");
    await runtimes.reconcile();
    await lifecycle.resumeAll();
    assert.equal(stops.mock.callCount(), 0);
    assert.equal((await getInstance(database.pool, agentId, removing.id))?.state, "removing");
    assert.ok(existsSync(home(removing.id)));

    sandboxes.unreadMachines = [];
    await runtimes.reconcile();
    await lifecycle.resumeAll();
    assert.equal(await getInstance(database.pool, agentId, removing.id), null);
  });

  test(`a removal keeps a home on a host the last pass did not read, where a container may still mount it, on ${where}`, async () => {
    const { agentId, lifecycle, home, sandboxes, runtimes } = await setup(remote);
    const removed = await lifecycle.add(agentId, 2, CAPS);
    writeFileSync(path.join(home(removed.id), "kept.txt"), "x");
    sandboxes.unreadMachines = [removed.home_machine_id];
    await runtimes.reconcile();
    // The host answers again, with a container that serves the whole machine no pass has removed yet.
    sandboxes.unreadMachines = [];
    sandboxes.leave(null, { machineId: removed.home_machine_id, installId: null });
    await assert.rejects(lifecycle.remove(agentId, removed.id), refusal(503, /could not finish removing the instance \(home removal failed\)/));
    assert.equal((await getInstance(database.pool, agentId, removed.id))?.state, "removing");
    assert.ok(existsSync(path.join(home(removed.id), "kept.txt")));

    await runtimes.reconcile();
    assert.deepEqual(sandboxes.containers, []);
    await lifecycle.remove(agentId, removed.id);
    assert.equal(await getInstance(database.pool, agentId, removed.id), null);
    assert.equal(existsSync(home(removed.id)), false);
  });

  test(`a removal whose container does not stop keeps its home and its row removing until a boot stops it, on ${where}`, async () => {
    const { agentId, lifecycle, home, sandboxes, start } = await setup(remote);
    const sibling = await lifecycle.add(agentId, 2, CAPS);
    const removed = await lifecycle.add(agentId, 3, CAPS);
    for (const id of [sibling.id, removed.id]) writeFileSync(path.join(home(id), "kept.txt"), id);
    await start(sibling.id);
    await start(removed.id);
    const release = refuseStops(sandboxes);
    const kept = async () => {
      assert.equal((await getInstance(database.pool, agentId, removed.id))?.state, "removing");
      assert.ok(existsSync(path.join(home(removed.id), "kept.txt")));
      assert.equal((await getInstance(database.pool, agentId, sibling.id))?.state, "ready", "the sibling stays");
      assert.ok(existsSync(path.join(home(sibling.id), "kept.txt")));
    };

    const lines = await captureLogLines(() =>
      assert.rejects(lifecycle.remove(agentId, removed.id), refusal(503, /instance stop failed\); removal will retry/)),
    );
    assert.deepEqual(
      lines.filter((line) => line.operation === "instance.stop").map((line) => line.instance_id),
      [removed.id],
      "the failed stop is logged by instance id",
    );
    await kept();

    // A boot whose stop fails again leaves everything in place.
    await lifecycle.resumeAll();
    await kept();

    release();
    await lifecycle.resumeAll();
    assert.equal(await getInstance(database.pool, agentId, removed.id), null);
    assert.equal(existsSync(home(removed.id)), false);
    assert.deepEqual(sandboxes.running, [sibling.id], "the sibling's container keeps running");
    assert.equal((await getInstance(database.pool, agentId, sibling.id))?.state, "ready");
    assert.ok(existsSync(path.join(home(sibling.id), "kept.txt")));
  });

  test(`a change of machine beside an unfinished removal takes every instance and leaves each home where it is, on ${where}`, async () => {
    // An organisation of its own, so its second machine leaves the other tests' placements alone.
    const orgId = remote ? "org_ar_change_remote" : "org_ar_change_mounted";
    const owner = await database.pool.query<{ id: string }>("SELECT id FROM users LIMIT 1");
    await insertOrg(database.pool, { orgId, name: orgId, slug: orgId.replaceAll("_", "-"), userId: owner.rows[0]?.id ?? "" }, new Date());
    await insertGuild(database.pool, { guildId: `guild_${orgId}`, name: orgId, orgId }, new Date());
    const { agentId, machines, lifecycle, home, sandboxes, start } = await setup(remote, { orgId, guildId: `guild_${orgId}` });
    mkdirSync(home(agentId), { recursive: true });
    const target = (await insertMachine(database.pool, orgId, {
      name: `ar-target-${agentCount}`, box: "standard", cpu: null, memory_mib: null, max_workspace_mib: 4096,
    }, new Date())).id;
    const sibling = await lifecycle.add(agentId, 2, CAPS);
    const removed = await lifecycle.add(agentId, 3, CAPS);
    for (const id of [agentId, sibling.id, removed.id]) writeFileSync(path.join(home(id), "kept.txt"), id);
    await start(removed.id);
    const release = refuseStops(sandboxes);
    await captureLogLines(() => assert.rejects(lifecycle.remove(agentId, removed.id), refusal(503, /removal will retry/)));

    await machines.assignMachine(agentId, target);
    const placed = await listInstances(database.pool, agentId);
    assert.deepEqual(placed.map((instance) => [instance.id, instance.machine_id, instance.state]), [
      [agentId, target, "ready"], [sibling.id, target, "ready"], [removed.id, target, "removing"],
    ]);
    for (const id of [agentId, sibling.id, removed.id]) assert.ok(existsSync(path.join(home(id), "kept.txt")));

    release();
    await lifecycle.remove(agentId, removed.id);
    assert.equal(existsSync(home(removed.id)), false, "the removal finds the home where it was made");
    assert.ok(existsSync(path.join(home(sibling.id), "kept.txt")));
  });
}

/** Makes every container removal fail until the returned function is called. */
function refuseStops(sandboxes: FakeSandboxes): () => void {
  const destroy = sandboxes.destroy.bind(sandboxes);
  sandboxes.destroy = async () => {
    throw new SandboxError("container removal failed");
  };
  return () => {
    sandboxes.destroy = destroy;
  };
}

for (const remote of [false, true]) {
  test(`a home that cannot be removed is 503, the instance removing, and a retry completes, on ${remote ? "a remote" : "a mounted"} workspace`, async () => {
    const { agentId, root, lifecycle, home, sandboxes } = await setup(remote);
    const removed = await lifecycle.add(agentId, 2, CAPS);
    const failing = { on: true };
    class Busy extends MountedWorkspace {
      override async remove(id: InstanceId): Promise<void> {
        if (failing.on) throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" });
        await super.remove(id);
      }
    }
    Object.assign(sandboxes, { workspace: async (id: string) => new Busy(root, id) });
    const lines = await captureLogLines(() => assert.rejects(lifecycle.remove(agentId, removed.id), refusal(503, /home removal failed/)));
    assert.deepEqual(lines.filter((line) => line.operation === "home.remove").map((line) => line.instance_id), [removed.id]);
    assert.equal((await getInstance(database.pool, agentId, removed.id))?.state, "removing");
    failing.on = false;
    await lifecycle.remove(agentId, removed.id);
    assert.equal(await getInstance(database.pool, agentId, removed.id), null);
    assert.equal(existsSync(home(removed.id)), false);
  });
}

test("concurrent adds at one ordinal add one instance", async () => {
  const { agentId, lifecycle } = await setup(false);
  const results = await Promise.allSettled([lifecycle.add(agentId, 2, CAPS), lifecycle.add(agentId, 2, CAPS)]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal((await listInstances(database.pool, agentId)).length, 2);
});

test("a machine's cap counts instances", async () => {
  const { agentId, lifecycle } = await setup(false);
  const seated = (await database.pool.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM agent_instances WHERE machine_id = (SELECT machine_id FROM agents WHERE id = $1)`,
    [agentId],
  )).rows[0]?.count ?? 0;
  await assert.rejects(lifecycle.add(agentId, 2, { maxInstancesPerAgent: 3, maxPerMachine: seated }), refusal(409, /machine is full/));
});

test("an add whose home cannot be made is discarded, and a repeat at its ordinal adds it", async () => {
  const { agentId, lifecycle, machines } = await setup(false);
  const prepare = machines.prepareInstanceHome.bind(machines);
  machines.prepareInstanceHome = async () => {
    throw new Error("worker unreachable");
  };
  await assert.rejects(lifecycle.add(agentId, 2, CAPS), /worker unreachable/);
  assert.deepEqual((await listInstances(database.pool, agentId)).map((instance) => instance.ordinal), [1]);
  machines.prepareInstanceHome = prepare;
  const added = await lifecycle.add(agentId, 2, CAPS);
  assert.equal(added.state, "ready");
  assert.deepEqual(
    (await listInstances(database.pool, agentId)).map((instance) => [instance.ordinal, instance.state]),
    [[1, "ready"], [2, "ready"]],
  );
});

test("an add whose discard fails too stays provisioning, and a removal takes it", async () => {
  const { agentId, lifecycle, machines } = await setup(false);
  const removeHome = machines.removeInstanceHome.bind(machines);
  machines.prepareInstanceHome = async () => {
    throw new Error("worker unreachable");
  };
  machines.removeInstanceHome = async () => ({
    message: "home removal failed",
    fields: { agent_id: agentId, operation: "home.remove" },
    error: new Error("worker unreachable"),
  });
  const lines = await captureLogLines(() => assert.rejects(lifecycle.add(agentId, 2, CAPS), /worker unreachable/));
  assert.deepEqual(lines.filter((line) => line.operation === "home.remove").map((line) => line.agent_id), [agentId]);
  const left = await listInstances(database.pool, agentId);
  assert.deepEqual(left.map((instance) => [instance.ordinal, instance.state]), [[1, "ready"], [2, "provisioning"]]);
  await assert.rejects(lifecycle.add(agentId, 2, CAPS), refusal(409, /ordinal is taken/));
  machines.removeInstanceHome = removeHome;
  await lifecycle.remove(agentId, left[1]?.id ?? "");
  assert.deepEqual((await listInstances(database.pool, agentId)).map((instance) => instance.ordinal), [1]);
});
