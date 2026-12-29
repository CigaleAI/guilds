import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { InstanceId } from "../../src/lib/instance-ids.js";
import { RunRequestError } from "../../src/generation/errors.js";
import { sleep } from "../../src/lib/event.js";
import { newId } from "../../src/lib/ids.js";
import { SandboxError } from "../../src/sandbox/sdk.js";
import { MountedWorkspace } from "../../src/sandbox/workspace.js";
import { tempDir } from "../helpers/env.js";
import { FakeDB, FakeSandboxes, guildDb, guildNotes, makeLoop } from "../helpers/generation.js";

type MoveCall = { agentId: string; machineId: string; options: unknown };

const SECOND = newId("inst");

/** A FakeDB whose agent a_1 sits on mach_1, and that records the moves it is asked for. */
function movableDb(result: "moved" | "gone" | Error = "moved"): FakeDB & { moves: MoveCall[] } {
  const db = new FakeDB({}) as FakeDB & { moves: MoveCall[]; moveAgent?: unknown };
  db.moves = [];
  db.moveAgent = async (agentId: string, machineId: string, options?: unknown) => {
    db.moves.push({ agentId, machineId, options });
    if (result instanceof Error) {
      throw result;
    }
    return result === "gone" ? null : { from: { machineId: "mach_1", slot: 0 }, to: { machineId, slot: 0 } };
  };
  return db;
}

function home(root: string, machineId: string): string {
  const dir = path.join(root, machineId, "a_1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "notes.txt"), "kept");
  return dir;
}

const refusal = (status: number, pattern: RegExp) => (error: unknown) =>
  error instanceof RunRequestError && error.status === status && pattern.test(error.message);

test("a move stops the agent on the machine it leaves and carries its home to the other", async () => {
  const root = tempDir("guilds-move-");
  home(root, "mach_1");
  const db = movableDb();
  const sandboxes = new FakeSandboxes();
  sandboxes.running.add("mach_1");
  const loop = makeLoop(db, {}, root, sandboxes);
  await loop.machines.moveAgent("a_1", "mach_2", { maxAgentsPerMachine: 4, needs: { browser: false, harness: null } });
  assert.deepEqual(db.moves, [{
    agentId: "a_1",
    machineId: "mach_2",
    options: {
      maxAgentsPerMachine: 4,
      needs: { browser: false, harness: null },
      worker: { provider: "local", id: `local/${path.resolve(root)}` },
    },
  }]);
  assert.deepEqual(sandboxes.stopped, [{ agentId: "a_1", what: "purge" }]);
  assert.equal(existsSync(path.join(root, "mach_1", "a_1")), false);
  assert.equal(readFileSync(path.join(root, "mach_2", "a_1", "notes.txt"), "utf8"), "kept");
  assert.equal(loop.isAgentBusy("a_1"), false);
});

test("a move onto the machine the agent sits on does nothing", async () => {
  const root = tempDir("guilds-move-");
  home(root, "mach_1");
  const db = movableDb();
  const sandboxes = new FakeSandboxes();
  sandboxes.running.add("mach_1");
  await makeLoop(db, {}, root, sandboxes).machines.moveAgent("a_1", "mach_1");
  assert.deepEqual(db.moves, []);
  assert.deepEqual(sandboxes.stopped, []);
  assert.equal(existsSync(path.join(root, "mach_1", "a_1", "notes.txt")), true);
});

test("a move is refused for an unknown agent and a busy one", async () => {
  const root = tempDir("guilds-move-");
  const db = movableDb();
  const loop = makeLoop(db, {}, root, new FakeSandboxes());
  await assert.rejects(() => loop.machines.moveAgent("a_404", "mach_2"), refusal(404, /agent not found/));
  await loop.beginGeneration("r_1", "a_1");
  await assert.rejects(() => loop.machines.moveAgent("a_1", "mach_2"), refusal(409, /already generating/));
  loop.endGeneration("r_1");
  assert.deepEqual(db.moves, []);
});

test("a move needs the same known host even when workspace paths match", async () => {
  const root = tempDir("guilds-move-");
  home(root, "mach_1");
  const db = movableDb();
  const sandboxes = new FakeSandboxes() as FakeSandboxes & { machineHost?: unknown };
  sandboxes.machineHost = async (id: string) =>
    id === "missing" ? null : { hostId: id, workspaceRoot: root, proxyUrl: "" };
  const loop = makeLoop(db, {}, root, sandboxes);
  await assert.rejects(loop.machines.moveAgent("a_1", "mach_2"), refusal(409, /different hosts/));
  await assert.rejects(loop.machines.moveAgent("a_1", "missing"), refusal(409, /unavailable/));
  assert.deepEqual(db.moves, []);
  assert.ok(existsSync(path.join(root, "mach_1", "a_1", "notes.txt")));
});

test("a move is refused across workspace roots and onto a home already on the target", async () => {
  const root = tempDir("guilds-move-");
  home(root, "mach_1");
  const db = movableDb();
  const sandboxes = new FakeSandboxes() as FakeSandboxes & { machineHost?: unknown };
  sandboxes.machineHost = async (machineId: string) => ({
    hostId: machineId === "mach_far" ? "host_2" : "host_1",
    workspaceRoot: machineId === "mach_far" ? path.join(root, "elsewhere") : root,
    proxyUrl: "http://proxy.test",
  });
  const loop = makeLoop(db, {}, root, sandboxes);
  await assert.rejects(() => loop.machines.moveAgent("a_1", "mach_far"), refusal(409, /different hosts/));
  home(root, "mach_2");
  await assert.rejects(() => loop.machines.moveAgent("a_1", "mach_2"), refusal(409, /already holds a home/));
  assert.deepEqual(db.moves, []);
  assert.equal(existsSync(path.join(root, "mach_1", "a_1", "notes.txt")), true);
  assert.equal(loop.isAgentBusy("a_1"), false);
});

test("a move the database refuses leaves every home where it was", async () => {
  for (const result of [new RunRequestError(409, "mach_2 is full"), "gone"] as const) {
    const root = tempDir("guilds-move-");
    home(root, "mach_1");
    const loop = makeLoop(movableDb(result), {}, root, new FakeSandboxes());
    await assert.rejects(
      () => loop.machines.moveAgent("a_1", "mach_2"),
      result === "gone" ? refusal(404, /agent not found/) : refusal(409, /mach_2 is full/),
    );
    assert.equal(readFileSync(path.join(root, "mach_1", "a_1", "notes.txt"), "utf8"), "kept");
    assert.equal(existsSync(path.join(root, "mach_2", "a_1")), false);
    assert.equal(loop.isAgentBusy("a_1"), false);
  }
});

test("an agent with no home yet moves without one", async () => {
  const root = tempDir("guilds-move-");
  const db = movableDb();
  await makeLoop(db, {}, root, new FakeSandboxes()).machines.moveAgent("a_1", "mach_2");
  assert.equal(db.moves.length, 1);
  assert.equal(existsSync(path.join(root, "mach_2", "a_1")), false);
});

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
  const root = tempDir("guilds-move-");
  const db = movableDb();
  db.extraInstances = [{ id: SECOND, ordinal: 2, machine_slot: 1 }];
  for (const id of ["a_1", SECOND]) {
    mkdirSync(path.join(root, "mach_1", id), { recursive: true });
    writeFileSync(path.join(root, "mach_1", id, "notes.txt"), id);
  }
  const sandboxes = remote ? remoteSandboxes(root) : new FakeSandboxes();
  sandboxes.running.add("mach_1");
  return { root, db, sandboxes };
}

for (const remote of [false, true]) {
  const where = remote ? "a remote workspace" : "a mounted workspace";

  test(`a move stops and carries every instance on ${where}`, async () => {
    const { root, db, sandboxes } = twoInstances(remote);
    const loop = makeLoop(db, {}, root, sandboxes);
    await loop.machines.moveAgent("a_1", "mach_2");
    assert.deepEqual(sandboxes.stopped, [{ agentId: "a_1", what: "purge" }, { agentId: "a_1", what: "purge" }]);
    assert.deepEqual(sandboxes.purgedInstances, ["a_1", SECOND]);
    for (const id of ["a_1", SECOND]) {
      assert.equal(existsSync(path.join(root, "mach_1", id)), false);
      assert.equal(readFileSync(path.join(root, "mach_2", id, "notes.txt"), "utf8"), id);
    }
    assert.deepEqual(db.agentMoves, []);
  });

  test(`a move cut off after each home step resumes at boot on ${where}`, async () => {
    for (const movedBeforeCut of [0, 1, 2]) {
      const { root, db, sandboxes } = twoInstances(remote);
      const worker = remote ? { provider: "west", id: "1/disk" } : { provider: "local", id: `local/${path.resolve(root)}` };
      // The database moved; the process stopped after `movedBeforeCut` homes had moved.
      db.agentMoves = [{ agentId: "a_1", fromMachineId: "mach_1", toMachineId: "mach_2", worker }];
      for (const id of ["a_1", SECOND].slice(0, movedBeforeCut)) {
        mkdirSync(path.join(root, "mach_2"), { recursive: true });
        renameSync(path.join(root, "mach_1", id), path.join(root, "mach_2", id));
      }
      const loop = makeLoop(db, {}, root, sandboxes);
      await loop.resumeLifecycle();
      for (const id of ["a_1", SECOND]) {
        assert.equal(existsSync(path.join(root, "mach_1", id)), false, `${movedBeforeCut}: ${id} left`);
        assert.equal(readFileSync(path.join(root, "mach_2", id, "notes.txt"), "utf8"), id);
      }
      assert.deepEqual(db.agentMoves, [], `${movedBeforeCut}: move ended`);
    }
  });

  test(`a move recorded on another worker stays recorded on ${where}`, async () => {
    const { root, db, sandboxes } = twoInstances(remote);
    db.agentMoves = [{ agentId: "a_1", fromMachineId: "mach_1", toMachineId: "mach_2", worker: { provider: "gone", id: "0/x" } }];
    await makeLoop(db, {}, root, sandboxes).resumeLifecycle();
    assert.equal(db.agentMoves.length, 1);
    assert.equal(readFileSync(path.join(root, "mach_1", SECOND, "notes.txt"), "utf8"), SECOND);
  });

  test(`a deletion stops and removes every instance and resumes at boot on ${where}`, async () => {
    const { root, db, sandboxes } = twoInstances(remote);
    mkdirSync(path.join(root, "mach_1", "a_other"), { recursive: true });
    const loop = makeLoop(db, NOTES, root, sandboxes);
    await loop.deleteAgent("a_1");
    assert.deepEqual(sandboxes.purgedInstances, ["a_1", SECOND]);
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

  test(`a deletion whose processes do not stop keeps every home and the agent deleting until boot stops them on ${where}`, async () => {
    const { root, db, sandboxes } = twoInstances(remote);
    mkdirSync(path.join(root, "mach_1", "a_other"), { recursive: true });
    let stops = false;
    const stop = sandboxes.purgeAgent.bind(sandboxes);
    sandboxes.purgeAgent = async (sandbox, seat) => {
      if (!stops) {
        throw new SandboxError("agent-stop failed");
      }
      return stop(sandbox, seat);
    };
    const kept = () => {
      for (const id of ["a_1", SECOND]) {
        assert.equal(readFileSync(path.join(root, "mach_1", id, "notes.txt"), "utf8"), id);
      }
      assert.deepEqual(db.deletingAgents, ["a_1"], "the agent's row, with its instances' slots, stays deleting");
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
    assert.deepEqual(sandboxes.purgedInstances, ["a_1", SECOND], "another agent's processes are not stopped");
    assert.ok(existsSync(path.join(root, "mach_1", "a_other")), "another agent's home stays");
  });
}

/** Claims an instance of another guild's agent on mach_1 and begins its generation, so the machine is busy. */
function busyMachine(loop: ReturnType<typeof makeLoop>): string {
  const claim = loop.generations.claim([{ agentId: "a_other", instanceId: "a_other", guildId: "guild_other", machineId: "mach_1" }], "r_other");
  assert.ok(claim);
  loop.beginClaimed(claim);
  return claim.runId;
}

/** Waits until the machine's container is gone, which a stale machine's release does without being awaited. */
async function containerGone(sandboxes: FakeSandboxes): Promise<void> {
  for (let wait = 0; wait < 50 && sandboxes.running.has("mach_1"); wait += 1) await sleep(10);
}

test("a deletion on a runtime that cannot prove its stop recycles the idle machine's container and completes", async () => {
  const { root, db, sandboxes } = twoInstances(false);
  sandboxes.purgeProof = "unverified";
  await makeLoop(db, NOTES, root, sandboxes).deleteAgent("a_1");
  assert.deepEqual(sandboxes.destroyed, ["mach_1"]);
  for (const id of ["a_1", SECOND]) assert.equal(existsSync(path.join(root, "mach_1", id)), false);
  assert.deepEqual(db.deletingAgents, []);
});

test("a deletion on a runtime that cannot prove its stop, beside a generation, waits for the container to go", async () => {
  const { root, db, sandboxes } = twoInstances(false);
  sandboxes.purgeProof = "unverified";
  const loop = makeLoop(db, NOTES, root, sandboxes);
  const runId = busyMachine(loop);
  await assert.rejects(loop.deleteAgent("a_1"), refusal(503, /cannot prove cleanup.*deletion will retry on a repeat or at the next startup/));
  for (const id of ["a_1", SECOND]) assert.equal(readFileSync(path.join(root, "mach_1", id, "notes.txt"), "utf8"), id);
  assert.deepEqual(db.deletingAgents, ["a_1"], "the agent stays deleting, its slots held");
  assert.deepEqual(sandboxes.destroyed, []);
  assert.ok(loop.machines.stale.has("mach_1"));
  loop.endGeneration(runId);
  await containerGone(sandboxes);
  assert.deepEqual(sandboxes.destroyed, ["mach_1"]);
  await loop.resumeLifecycle();
  assert.deepEqual(db.deletingAgents, []);
  for (const id of ["a_1", SECOND]) assert.equal(existsSync(path.join(root, "mach_1", id)), false);
});

test("a move off a runtime that cannot prove its stop recycles the idle machine's container and moves", async () => {
  const { root, db, sandboxes } = twoInstances(false);
  sandboxes.purgeProof = "unverified";
  await makeLoop(db, {}, root, sandboxes).machines.moveAgent("a_1", "mach_2");
  assert.deepEqual(sandboxes.destroyed, ["mach_1"]);
  assert.equal(db.moves.length, 1);
  for (const id of ["a_1", SECOND]) assert.equal(readFileSync(path.join(root, "mach_2", id, "notes.txt"), "utf8"), id);
});

test("a move off a runtime that cannot prove its stop, beside a generation, is refused and moves nothing", async () => {
  const { root, db, sandboxes } = twoInstances(false);
  sandboxes.purgeProof = "unverified";
  const loop = makeLoop(db, {}, root, sandboxes);
  const runId = busyMachine(loop);
  const unmoved = () => {
    assert.deepEqual(db.moves, []);
    for (const id of ["a_1", SECOND]) assert.equal(readFileSync(path.join(root, "mach_1", id, "notes.txt"), "utf8"), id);
  };
  await assert.rejects(
    loop.machines.moveAgent("a_1", "mach_2"),
    refusal(503, /cannot prove cleanup.*it was not moved: retry the move/),
  );
  unmoved();
  assert.equal(loop.isAgentBusy("a_1"), false);

  loop.endGeneration(runId);
  await containerGone(sandboxes);
  assert.deepEqual(sandboxes.destroyed, ["mach_1"]);
  unmoved();
  await loop.resumeLifecycle();
  unmoved();

  await loop.machines.moveAgent("a_1", "mach_2");
  assert.equal(db.moves.length, 1);
  for (const id of ["a_1", SECOND]) assert.equal(readFileSync(path.join(root, "mach_2", id, "notes.txt"), "utf8"), id);
});

test("a guild deletion on a runtime that cannot prove its stop, beside a generation, deletes nothing until it is retried", async () => {
  const root = tempDir("guilds-move-");
  const agentIds = ["a_1", "a_2"];
  for (const id of agentIds) {
    mkdirSync(path.join(root, "mach_1", id), { recursive: true });
    writeFileSync(path.join(root, "mach_1", id, "notes.txt"), id);
  }
  const db = guildDb(agentIds);
  const notes = guildNotes();
  const sandboxes = new FakeSandboxes();
  sandboxes.running.add("mach_1");
  sandboxes.purgeProof = "unverified";
  const loop = makeLoop(db, notes, root, sandboxes);
  const runId = busyMachine(loop);
  const kept = () => {
    for (const id of agentIds) assert.equal(readFileSync(path.join(root, "mach_1", id, "notes.txt"), "utf8"), id);
    assert.deepEqual(db.purged, [], "the guild's rows stay");
    assert.deepEqual(notes.deleted, []);
  };
  await assert.rejects(loop.deleteGuild("guild_1"), refusal(503, /cannot prove cleanup.*guild was not deleted: retry the deletion/));
  kept();
  assert.deepEqual(sandboxes.destroyed, []);
  assert.equal(loop.isDeletingGuild("guild_1"), false);

  loop.endGeneration(runId);
  await containerGone(sandboxes);
  assert.deepEqual(sandboxes.destroyed, ["mach_1"]);
  kept();
  await loop.resumeLifecycle();
  kept();

  await loop.deleteGuild("guild_1");
  assert.deepEqual(db.purged, ["guild_1"]);
  assert.deepEqual(notes.deleted, [["acme", "research"]]);
  for (const id of agentIds) assert.equal(existsSync(path.join(root, "mach_1", id)), false);
});

test("a deletion whose home cannot be removed is 503, the agent left deleting, and a retry completes", async () => {
  const root = tempDir("guilds-move-");
  const db = movableDb();
  db.extraInstances = [{ id: SECOND, ordinal: 2, machine_slot: 1 }];
  const failing = { on: true };
  class Busy extends MountedWorkspace {
    override async remove(id: InstanceId): Promise<void> {
      if (failing.on && id === SECOND) throw Object.assign(new Error("ENOTEMPTY: directory not empty"), { code: "ENOTEMPTY" });
      await super.remove(id);
    }
  }
  for (const id of ["a_1", SECOND]) mkdirSync(path.join(root, "mach_1", id), { recursive: true });
  const sandboxes = Object.assign(new FakeSandboxes(), { workspace: async (id: string) => new Busy(root, id) });
  sandboxes.running.add("mach_1");
  const loop = makeLoop(db, NOTES, root, sandboxes);
  await assert.rejects(loop.deleteAgent("a_1"), refusal(503, /home removal failed\); deletion will retry/));
  assert.deepEqual(db.deletingAgents, ["a_1"]);
  assert.ok(existsSync(path.join(root, "mach_1", SECOND)));
  failing.on = false;
  await loop.deleteAgent("a_1");
  assert.deepEqual(db.deletingAgents, []);
  assert.equal(existsSync(path.join(root, "mach_1", SECOND)), false);
});
