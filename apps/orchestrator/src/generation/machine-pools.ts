/**
 * Emptying a machine's pool: every container in it stopped, and every start in it waiting, for as
 * long as work that needs the pool empty takes.
 */
import type { listMachineInstances, MachineInstanceRow } from "../db/machines.js";
import type { BoundQuery } from "../db/pg.js";
import { MachineBusyError, MachineChangedError, type MachineRow } from "../machines/index.js";
import type { RuntimeContainer } from "../sandbox/runtime.js";
import type { ActiveGenerations } from "./active-generations.js";
import { logOperationFailure, RunRequestError, type OperationFailure } from "./errors.js";
import type { GenerationSandboxes } from "./machines.js";
import type { InstanceRuntimes } from "./runtimes.js";

/** What a machine's pool is emptied through. */
export type MachinePoolsServices = {
  db: { listMachineInstances: BoundQuery<typeof listMachineInstances> };
  sandboxes: Pick<GenerationSandboxes, "listContainers" | "removeContainer">;
  generations: Pick<ActiveGenerations, "isInstanceClaimed" | "lockLifecycle">;
  runtimes: Pick<InstanceRuntimes, "stop">;
};

/** The machine a pool is, as a refusal names it. */
export type PoolMachine = Pick<MachineRow, "id" | "name">;

/** The ids of the instances these containers run. */
function instanceIdsOf(containers: readonly RuntimeContainer[]): string[] {
  return containers.flatMap((container) => container.instanceId ?? []);
}

/** The refusal of a machine whose containers cannot be confirmed gone, its cause logged. */
function unconfirmed(machine: PoolMachine, failure: OperationFailure): RunRequestError {
  logOperationFailure(failure);
  return new RunRequestError(503, `could not confirm that the containers of ${machine.name} stopped; it keeps its size: try again`);
}

export class MachinePools {
  constructor(private readonly services: MachinePoolsServices) {}

  /**
   * Runs `work` with the machine's pool empty. The lifecycle lock of every agent that has an
   * instance on the machine, or a container in its pool, is held exclusively from before the pool
   * is looked at until `work` ends, so a start in it waits and reads the machine as `work` left it.
   * `work` is given those agents: one placed on the machine meanwhile is not among them. Refused
   * with `MachineBusyError`, nothing stopped, while one of the instances is claimed; with 503 when
   * a container does not stop or the machine's host cannot be read. Agents are locked in the order
   * of their ids, as every holder of several locks them.
   */
  async withEmptyPool<T>(machine: PoolMachine, work: (heldAgents: ReadonlySet<string>) => Promise<T>): Promise<T> {
    const listedIds = instanceIdsOf(await this.listContainers(machine));
    const instances = await this.services.db.listMachineInstances(machine.id, listedIds);
    const heldAgents = new Set(instances.map((instance) => instance.agent_id).sort());
    const unlocks: Array<() => void> = [];
    try {
      for (const agentId of heldAgents) {
        unlocks.push(await this.services.generations.lockLifecycle(agentId, "exclusive"));
      }
      await this.stopIdle(machine, listedIds, heldAgents);
      await this.removeLeft(machine, heldAgents);
      return await work(heldAgents);
    } finally {
      unlocks.forEach((unlock) => unlock());
    }
  }

  /** Stops every instance with a recorded container in the pool, once none on the machine or in the pool is claimed. */
  private async stopIdle(machine: PoolMachine, listedIds: readonly string[], heldAgents: ReadonlySet<string>): Promise<void> {
    const instances = await this.listHeldInstances(machine, listedIds, heldAgents);
    // A generation that claims an instance from here on waits for its agent's lock to start its container.
    this.assertNoneClaimed(machine, instances.map((instance) => instance.id));
    for (const { id: instanceId, agent_id: agentId } of instances.filter((instance) => instance.in_pool)) {
      const failure = await this.services.runtimes.stop({ agentId, instanceId, machineId: machine.id });
      if (failure !== null) {
        throw unconfirmed(machine, failure);
      }
    }
  }

  /** Removes the containers still listed in the pool: those no row records there, one that serves the whole machine included. */
  private async removeLeft(machine: PoolMachine, heldAgents: ReadonlySet<string>): Promise<void> {
    const left = await this.listContainers(machine);
    await this.listHeldInstances(machine, instanceIdsOf(left), heldAgents);
    this.assertNoneClaimed(machine, instanceIdsOf(left));
    for (const container of left) {
      const removal = await this.confirm(machine, () => this.services.sandboxes.removeContainer(container));
      if (removal === "replaced") {
        throw new MachineChangedError(machine.name);
      }
    }
  }

  /** Refuses the machine while a run holds one of the instances. */
  private assertNoneClaimed(machine: PoolMachine, instanceIds: readonly string[]): void {
    const working = instanceIds.filter((instanceId) => this.services.generations.isInstanceClaimed(instanceId));
    if (working.length > 0) {
      throw new MachineBusyError(machine.name, working.length);
    }
  }

  /** The instances on the machine, in its pool, or listed there; refused when the agent of one is not held. */
  private async listHeldInstances(
    machine: PoolMachine,
    listedIds: readonly string[],
    heldAgents: ReadonlySet<string>,
  ): Promise<MachineInstanceRow[]> {
    const instances = await this.services.db.listMachineInstances(machine.id, listedIds);
    if (instances.some((instance) => !heldAgents.has(instance.agent_id))) {
      throw new MachineChangedError(machine.name);
    }
    return instances;
  }

  /** The containers listed in the machine's pool; refused with 503 when its host cannot be read now. */
  private async listContainers(machine: PoolMachine): Promise<RuntimeContainer[]> {
    const { containers, unreadMachines } = await this.confirm(machine, () => this.services.sandboxes.listContainers());
    if (unreadMachines.includes(machine.id)) {
      throw new RunRequestError(503, `the host of ${machine.name} cannot be read now, and the machine keeps its size; try again`);
    }
    return containers.filter((container) => container.machineId === machine.id);
  }

  /** What the provider answers; refused with 503 when it cannot. */
  private async confirm<T>(machine: PoolMachine, ask: () => Promise<T>): Promise<T> {
    try {
      return await ask();
    } catch (error) {
      throw unconfirmed(machine, {
        message: "machine pool not emptied", fields: { machine_id: machine.id, operation: "machine.empty" }, error,
      });
    }
  }
}
