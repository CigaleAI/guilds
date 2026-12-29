import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { InstanceId } from "../../src/lib/instance-ids.js";
import { RunRequestError } from "../../src/generation/errors.js";
import { newId } from "../../src/lib/ids.js";
import type { MachineAssignmentLimits } from "../../src/machines/placement.js";
import { SandboxError } from "../../src/sandbox/sdk.js";
import { MountedWorkspace } from "../../src/sandbox/workspace.js";
import { tempDir } from "../helpers/env.js";
import { agentRow, FakeDB, FakeSandboxes, makeLoop } from "../helpers/generation.js";

const SECOND = newId("inst");

/** A database whose agent a_1 sits on mach_1, and changes machine when it is asked to. */
class AssignableDB extends FakeDB {
  assigned: Array<{ machineId: string; limits: MachineAssignmentLimits }> = [];
  refusal: Error | null = null;

  async assignMachine(_agentId: string, machineId: string, limits: MachineAssignmentLimits): Promise<boolean> {
    if (this.refusal !== null) {
      throw this.refusal;
    }
    this.assigned.push({ machineId, limits });
    this.agent = { ...this.agent, machine_id: machineId };
    return true;
  }

  override agentOf(): string {
    return "a_1";
  }
}

const refusal = (status: number, pattern: RegExp) => (error: unknown) =>
  error instanceof RunRequestError && error.status === status && pattern.test(error.message);

/** Notes that keep nothing, for a deletion. */
const NOTES = { deleteAgent: async () => undefined };

/** A workspace provider of its own, as a remote worker is, keeping its homes under `root`. */
function remoteSandboxes(root: string): FakeSandboxes {
  class Worker extends MountedWorkspace {
    constructor(id: string) {
      super(root, id, { hostId: "west", volume: "disk", generation: "1" });
    }
  }
  return Object.assign(new FakeSandboxes(), { workspace: async (id: string) => new Worker(id) });
}

/** A db and root holding a_1 with a second instance, each home with its own notes, on mach_1. */
function twoInstances(remote: boolean) {
  const root = tempDir("guilds-homes-");
  const db = new AssignableDB({});
  db.extraInstances = [{ id: SECOND, ordinal: 2, home_machine_id: "mach_1" }];
  for (const id of ["a_1", SECOND]) {
    mkdirSync(path.join(root, "mach_1", id), { recursive: true });
    writeFileSync(path.join(root, "mach_1", id, "notes.txt"), id);
  }
  const sandboxes = remote ? remoteSandboxes(root) : new FakeSandboxes();
  sandboxes.leave("a_1");
  sandboxes.leave(SECOND);
  return { root, db, sandboxes };
}

const notesOf = (root: string, id: string) => readFileSync(path.join(root, "mach_1", id, "notes.txt"), "utf8");

test("a change of machine moves no home, leaves a busy instance its container, and takes effect at its next start", async () => {
  const { root, db, sandboxes } = twoInstances(false);
  sandboxes.containers = [];
  const loop = makeLoop(db, {}, root, sandboxes);
  await loop.runtimes.start(agentRow());
  await loop.beginGeneration("r_1", "a_1");
  await loop.machines.assignMachine("a_1", "mach_2", { maxAgentsPerMachine: 4 });
  assert.deepEqual(db.assigned, [{ machineId: "mach_2", limits: { maxAgentsPerMachine: 4 } }]);
  assert.deepEqual(sandboxes.destroyed, []);
  const moved = agentRow({ machine_id: "mach_2" });
  await loop.runtimes.start(moved);
  assert.deepEqual(sandboxes.containers.map((item) => item.machineId), ["mach_1"], "a running instance stays in its pool");
  loop.endGeneration("r_1");
  assert.equal(await loop.runtimes.stopUnlessClaimed("a_1"), null);

  await loop.runtimes.start(moved);
  assert.deepEqual(sandboxes.containers.map((item) => item.machineId), ["mach_2"]);
  assert.deepEqual([sandboxes.created.at(-1)?.machine.id, sandboxes.created.at(-1)?.homeMachineId], ["mach_2", "mach_1"]);
  assert.equal(notesOf(root, "a_1"), "a_1");
  assert.equal(existsSync(path.join(root, "mach_2", "a_1")), false);
  loop.runtimes.cancelTimers();
});

test("an instance whose container died in the pool it left starts in the new one, the old container removed first", async () => {
  const { root, db, sandboxes } = twoInstances(false);
  sandboxes.containers = [];
  const loop = makeLoop(db, {}, root, sandboxes);
  await loop.runtimes.start(agentRow());
  for (const container of sandboxes.containers) {
    container.running = false;
  }
  await loop.runtimes.start(agentRow({ machine_id: "mach_2" }));
  assert.deepEqual(sandboxes.destroyed, ["a_1"]);
  assert.deepEqual(sandboxes.containers.map((item) => [item.machineId, item.running]), [["mach_2", true]]);
});

test("a change of machine is refused for an unknown agent, a machine on another worker, and one the database refuses", async () => {
  const { root, db } = twoInstances(false);
  class Worker extends MountedWorkspace {
    constructor(id: string) {
      super(root, id, { hostId: id === "mach_far" ? "east" : "west", volume: "disk", generation: "1" });
    }
  }
  const sandboxes = Object.assign(new FakeSandboxes(), { workspace: async (id: string) => new Worker(id) });
  const loop = makeLoop(db, {}, root, sandboxes);
  await assert.rejects(loop.machines.assignMachine("a_404", "mach_2"), refusal(404, /agent not found/));
  await assert.rejects(loop.machines.assignMachine("a_1", "mach_far"), refusal(409, /another host/));
  db.refusal = new RunRequestError(409, "mach_2 is full");
  await assert.rejects(loop.machines.assignMachine("a_1", "mach_2"), refusal(409, /mach_2 is full/));
  assert.deepEqual(db.assigned, []);
});

for (const remote of [false, true]) {
  const where = remote ? "a remote workspace" : "a mounted workspace";

  test(`a deletion stops and removes every instance and resumes at boot on ${where}`, async () => {
    const { root, db, sandboxes } = twoInstances(remote);
    mkdirSync(path.join(root, "mach_1", "a_other"), { recursive: true });
    const loop = makeLoop(db, NOTES, root, sandboxes);
    await loop.deleteAgent("a_1");
    assert.deepEqual(sandboxes.destroyed, ["a_1", SECOND]);
    for (const id of ["a_1", SECOND]) {
      assert.equal(existsSync(path.join(root, "mach_1", id)), false);
    }
    assert.ok(existsSync(path.join(root, "mach_1", "a_other")), "an unrelated home stays");
    assert.deepEqual(db.deletingAgents, []);

    // Cut off after the deletion was recorded, before its homes went: boot finishes it.
    const cut = twoInstances(remote);
    cut.db.deletingAgents = ["a_1"];
    await makeLoop(cut.db, NOTES, cut.root, cut.sandboxes).resumeLifecycle();
    for (const id of ["a_1", SECOND]) {
      assert.equal(existsSync(path.join(cut.root, "mach_1", id)), false);
    }
    assert.deepEqual(cut.db.deletingAgents, []);
  });

  test(`a boot that cannot read the host of a deleted agent's homes asks nothing of it, and the next that can finishes the deletion on ${where}`, async (t) => {
    const { root, db, sandboxes } = twoInstances(remote);
    db.deletingAgents = ["a_1"];
    sandboxes.unreadMachines = ["mach_1"];
    const stops = t.mock.method(sandboxes, "destroy");
    await makeLoop(db, NOTES, root, sandboxes).reconcile();
    assert.equal(stops.mock.callCount(), 0);
    assert.deepEqual([db.deletingAgents, notesOf(root, SECOND)], [["a_1"], SECOND]);

    sandboxes.unreadMachines = [];
    await makeLoop(db, NOTES, root, sandboxes).reconcile();
    assert.deepEqual([db.deletingAgents, existsSync(path.join(root, "mach_1", SECOND))], [[], false]);
  });

  test(`a deletion whose instances do not stop keeps every home and the agent deleting until boot stops them on ${where}`, async () => {
    const { root, db, sandboxes } = twoInstances(remote);
    mkdirSync(path.join(root, "mach_1", "a_other"), { recursive: true });
    let stops = false;
    const stop = sandboxes.destroy.bind(sandboxes);
    sandboxes.destroy = async (key) => {
      if (!stops) {
        throw new SandboxError("provider unavailable");
      }
      return stop(key);
    };
    const kept = () => {
      for (const id of ["a_1", SECOND]) {
        assert.equal(readFileSync(path.join(root, "mach_1", id, "notes.txt"), "utf8"), id);
      }
      assert.deepEqual(db.deletingAgents, ["a_1"], "the agent's row stays deleting");
    };
    await assert.rejects(makeLoop(db, NOTES, root, sandboxes).deleteAgent("a_1"), refusal(503, /deletion will retry/));
    kept();

    // A boot whose stop fails again leaves everything in place.
    await makeLoop(db, NOTES, root, sandboxes).resumeLifecycle();
    kept();

    stops = true;
    await makeLoop(db, NOTES, root, sandboxes).resumeLifecycle();
    for (const id of ["a_1", SECOND]) {
      assert.equal(existsSync(path.join(root, "mach_1", id)), false);
    }
    assert.deepEqual(db.deletingAgents, []);
    assert.deepEqual(sandboxes.destroyed, ["a_1", SECOND], "another agent's instances are not stopped");
    assert.ok(existsSync(path.join(root, "mach_1", "a_other")), "another agent's home stays");
  });
}

test("a deletion removes each home from the machine it is stored under", async () => {
  const { root, db, sandboxes } = twoInstances(false);
  db.agent = { ...db.agent, machine_id: "mach_2" };
  mkdirSync(path.join(root, "mach_2", "a_other"), { recursive: true });
  await makeLoop(db, NOTES, root, sandboxes).deleteAgent("a_1");
  assert.equal(existsSync(path.join(root, "mach_1", "a_1")), false);
  assert.equal(existsSync(path.join(root, "mach_1", SECOND)), false);
  assert.ok(existsSync(path.join(root, "mach_2", "a_other")));
});

test("a deletion whose home cannot be removed is 503, the agent left deleting, and a retry completes", async () => {
  const root = tempDir("guilds-homes-");
  const db = new AssignableDB({});
  db.extraInstances = [{ id: SECOND, ordinal: 2, home_machine_id: "mach_1" }];
  const failing = { on: true };
  class Busy extends MountedWorkspace {
    override async remove(id: InstanceId): Promise<void> {
      if (failing.on && id === SECOND) throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" });
      await super.remove(id);
    }
  }
  for (const id of ["a_1", SECOND]) mkdirSync(path.join(root, "mach_1", id), { recursive: true });
  const sandboxes = Object.assign(new FakeSandboxes(), { workspace: async (id: string) => new Busy(root, id) });
  const loop = makeLoop(db, NOTES, root, sandboxes);
  await assert.rejects(loop.deleteAgent("a_1"), refusal(503, /home removal failed\); deletion will retry/));
  assert.deepEqual(db.deletingAgents, ["a_1"]);
  assert.ok(existsSync(path.join(root, "mach_1", SECOND)));
  failing.on = false;
  await loop.deleteAgent("a_1");
  assert.deepEqual(db.deletingAgents, []);
  assert.equal(existsSync(path.join(root, "mach_1", SECOND)), false);
});
