import assert from "node:assert/strict";
import { test } from "node:test";
import { AdmissionCoordinator } from "../../src/admission/coordinator.js";
import type { MachineInstanceRow } from "../../src/db/machines.js";
import { ActiveGenerations } from "../../src/generation/active-generations.js";
import type { OperationFailure } from "../../src/generation/errors.js";
import { MachinePools } from "../../src/generation/machine-pools.js";
import type { RuntimeSeat } from "../../src/generation/runtimes.js";
import { asInstanceId } from "../../src/lib/instance-ids.js";
import { OPEN_POLICY } from "../../src/policy/index.js";
import { SandboxError } from "../../src/sandbox/sdk.js";
import { FakeSandboxes, QUIET_LIFECYCLE } from "../helpers/generation.js";

const MACHINE = { id: "mach_1", name: "build" };

function instance(id: string, agentId: string, isInPool: boolean): MachineInstanceRow {
  return { id: asInstanceId(id), agent_id: agentId, in_pool: isInPool };
}

/** Pools over `instances`, those the database ties to the machine, and the containers of a fake provider. */
class Fixture {
  readonly sandboxes = new FakeSandboxes();
  readonly generations = new ActiveGenerations(
    { ...QUIET_LIFECYCLE, getOpenBlockingIssue: async () => null } as never, new AdmissionCoordinator(), OPEN_POLICY,
  );
  /** The instances known by their id alone: on no machine here, until a listing names one. */
  elsewhere: MachineInstanceRow[] = [];
  stopped: string[] = [];
  stopFailure: OperationFailure | null = null;
  readonly pools: MachinePools;

  constructor(public instances: MachineInstanceRow[]) {
    this.pools = new MachinePools({
      db: {
        listMachineInstances: async (_machineId: string, listedIds: readonly string[]) =>
          [...this.instances, ...this.elsewhere.filter((row) => listedIds.includes(row.id))],
      },
      sandboxes: this.sandboxes,
      generations: this.generations,
      runtimes: { stop: async (seat: RuntimeSeat) => this.stop(seat) },
    });
  }

  private stop({ instanceId }: RuntimeSeat): OperationFailure | null {
    this.stopped.push(instanceId);
    return this.stopFailure;
  }

  claim(instanceId: string, agentId: string): void {
    assert.ok(this.generations.claim([{ instanceId, agentId, guildId: "guild_1" }], `r_${instanceId}`));
  }

  /** Whether `agentId`'s lifecycle lock is free, taken and given back at once. */
  async isFree(agentId: string): Promise<boolean> {
    const taking = this.generations.lockLifecycle(agentId, "exclusive").then((unlock) => { unlock(); return true; });
    return Promise.race([taking, new Promise<boolean>((resolve) => setImmediate(() => resolve(false)))]);
  }
}

const unused = async (): Promise<never> => assert.fail("the pool is not empty");

test("work has the pool empty and every agent of it locked, in the order of their ids, until it ends", async () => {
  const fixture = new Fixture([instance("i_b", "b", true), instance("i_a", "a", false)]);
  const locked: string[] = [];
  const lock = fixture.generations.lockLifecycle.bind(fixture.generations);
  fixture.generations.lockLifecycle = async (agentId, mode) => {
    locked.push(`${agentId} ${mode}`);
    return lock(agentId, mode);
  };
  const seen = await fixture.pools.withEmptyPool(MACHINE, async (heldAgents) => {
    assert.deepEqual(locked, ["a exclusive", "b exclusive"]);
    assert.deepEqual([await fixture.isFree("a"), await fixture.isFree("b")], [false, false]);
    return [...heldAgents];
  });
  assert.deepEqual([seen, fixture.stopped], [["a", "b"], ["i_b"]]);
  assert.deepEqual([await fixture.isFree("a"), await fixture.isFree("b")], [true, true]);
});

test("a pool is not emptied while an instance on its machine is claimed, with a container or without", async () => {
  const fixture = new Fixture([instance("i_a", "a", true), instance("i_b", "b", false), instance("i_c", "c", true)]);
  fixture.claim("i_b", "b");
  fixture.claim("i_c", "c");
  await assert.rejects(fixture.pools.withEmptyPool(MACHINE, unused), { name: "MachineBusyError", status: 409, message: /2 instances are working/ });
  assert.deepEqual([fixture.stopped, await fixture.isFree("a")], [[], true]);
});

test("a container that does not stop refuses with 503 and frees the agents", async () => {
  const fixture = new Fixture([instance("i_a", "a", true)]);
  fixture.stopFailure = { message: "instance stop failed", fields: { operation: "instance.stop" }, error: new SandboxError("it stays") };
  await assert.rejects(fixture.pools.withEmptyPool(MACHINE, unused), { name: "RunRequestError", status: 503 });
  assert.equal(await fixture.isFree("a"), true);
});

test("a provider that cannot list, or did not read the machine's host, refuses with 503 before anything stops", async () => {
  const fixture = new Fixture([instance("i_a", "a", true)]);
  fixture.sandboxes.unreadMachines = ["mach_2"];
  await fixture.pools.withEmptyPool(MACHINE, async () => undefined);
  assert.deepEqual(fixture.stopped, ["i_a"], "another machine's host is not asked for");
  fixture.stopped = [];
  fixture.sandboxes.unreadMachines = ["mach_1"];
  await assert.rejects(fixture.pools.withEmptyPool(MACHINE, unused), { status: 503, message: /host of build cannot be read now/ });
  fixture.sandboxes.listContainers = async () => { throw new SandboxError("no answer"); };
  await assert.rejects(fixture.pools.withEmptyPool(MACHINE, unused), { status: 503, message: /could not confirm/ });
  assert.deepEqual(fixture.stopped, []);
});

test("a container no row records in the pool goes with the others, and another machine's stays", async () => {
  const fixture = new Fixture([]);
  fixture.elsewhere = [instance("i_a", "a", false)];
  fixture.sandboxes.leave("i_a");
  fixture.sandboxes.leave(null);
  fixture.sandboxes.leave("i_b", { machineId: "mach_2" });
  const held = await fixture.pools.withEmptyPool(MACHINE, async (heldAgents) => [...heldAgents]);
  assert.deepEqual(held, ["a"]);
  assert.deepEqual(fixture.sandboxes.running, ["i_b"]);
});

test("a container no row records in the pool refuses while its instance is claimed", async () => {
  const fixture = new Fixture([]);
  fixture.elsewhere = [instance("i_a", "a", false)];
  fixture.sandboxes.leave("i_a");
  fixture.claim("i_a", "a");
  await assert.rejects(fixture.pools.withEmptyPool(MACHINE, unused), { name: "MachineBusyError" });
  assert.deepEqual(fixture.sandboxes.running, ["i_a"]);
});

test("a container listed only after the stops is left alone while its instance is claimed", async () => {
  const fixture = new Fixture([instance("i_a", "a", false)]);
  const list = fixture.sandboxes.listContainers.bind(fixture.sandboxes);
  fixture.sandboxes.listContainers = async () => {
    if (fixture.sandboxes.listings === 1) {
      fixture.claim("i_a", "a");
      fixture.sandboxes.leave("i_a");
    }
    return list();
  };
  await assert.rejects(fixture.pools.withEmptyPool(MACHINE, unused), { name: "MachineBusyError" });
  assert.deepEqual(fixture.sandboxes.running, ["i_a"]);
});

test("an agent that comes to the machine while others are waited for refuses the change", async () => {
  const fixture = new Fixture([instance("i_a", "a", true)]);
  const unlock = await fixture.generations.lockLifecycle("a", "shared");
  const emptying = fixture.pools.withEmptyPool(MACHINE, unused);
  await new Promise((resolve) => setImmediate(resolve));
  fixture.instances = [...fixture.instances, instance("i_b", "b", false)];
  unlock();
  await assert.rejects(emptying, { name: "MachineChangedError", status: 409 });
  assert.deepEqual(fixture.stopped, []);
});

test("a container that stays or is replaced as it is removed refuses the change", async () => {
  const fixture = new Fixture([]);
  fixture.sandboxes.leave(null);
  fixture.sandboxes.removeContainer = async () => "replaced";
  await assert.rejects(fixture.pools.withEmptyPool(MACHINE, unused), { name: "MachineChangedError" });
  fixture.sandboxes.removeContainer = async () => { throw new SandboxError("it stays"); };
  await assert.rejects(fixture.pools.withEmptyPool(MACHINE, unused), { status: 503 });
});
