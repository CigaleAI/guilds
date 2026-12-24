/**
 * Adding and removing an agent's instances, each under the agent's exclusive lifecycle lock, and
 * finishing at boot what a restart cut off. An added instance is `provisioning` until its home is
 * made; a removed one is `removing` from the moment its runs are detached until its row goes.
 */
import type { AgentRow } from "../db/agents.js";
import {
  addInstance,
  deleteInstanceRow,
  detachInstance,
  getInstance,
  listUnsettledInstances,
  setInstanceState,
  type InstanceCaps,
  type InstanceRow,
} from "../db/instances.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import type { InstanceId } from "../lib/instance-ids.js";
import type { ActiveGenerations } from "./active-generations.js";
import { logOperationFailure, RunRequestError, type OperationFailure } from "./errors.js";
import type { AgentMachines } from "./machines.js";

/** What a run whose instance was removed answers to Resume, a message, or a wake-up. */
export const INSTANCE_REMOVED = "this run's instance was removed";

/** The db/ functions instance lifecycle runs through. */
export type InstanceLifecycleDatabase = {
  getAgent(agentId: string): Promise<AgentRow | null>;
  addInstance: BoundQuery<typeof addInstance>;
  detachInstance: BoundQuery<typeof detachInstance>;
  deleteInstanceRow: BoundQuery<typeof deleteInstanceRow>;
  getInstance: BoundQuery<typeof getInstance>;
  setInstanceState: BoundQuery<typeof setInstanceState>;
  listUnsettledInstances: BoundQuery<typeof listUnsettledInstances>;
};

export function instanceLifecycleDatabase(db: Queryable): Omit<InstanceLifecycleDatabase, "getAgent"> {
  return {
    addInstance: bindQuery(db, addInstance),
    detachInstance: bindQuery(db, detachInstance),
    deleteInstanceRow: bindQuery(db, deleteInstanceRow),
    getInstance: bindQuery(db, getInstance),
    setInstanceState: bindQuery(db, setInstanceState),
    listUnsettledInstances: bindQuery(db, listUnsettledInstances),
  };
}

/** What instance lifecycle is run with. */
export type InstanceLifecycleServices = {
  db: InstanceLifecycleDatabase;
  machines: Pick<AgentMachines, "prepareInstanceHome" | "removeInstanceHome">;
  generations: ActiveGenerations;
};

const ADD_REFUSALS = {
  ordinal_taken: [409, "that instance ordinal is taken"],
  agent_full: [409, "the agent has as many instances as it may"],
  machine_full: [409, "the agent's machine is full"],
  agent_missing: [404, "agent not found"],
} as const;

const DETACH_REFUSALS = {
  missing: [404, "instance not found"],
  primary: [409, "the primary instance is never removed"],
  video_pending: [409, "a run of this instance has a video under way"],
} as const;

export class InstanceLifecycle {
  constructor(private readonly services: InstanceLifecycleServices) {}

  /**
   * Adds an instance at `ordinal`: its row `provisioning` in the lowest free slot, then its home
   * made empty, then `ready`, and waiters signalled. A repeat at a taken ordinal is 409.
   */
  async add(agentId: string, ordinal: number, caps: InstanceCaps): Promise<InstanceRow> {
    if (!Number.isInteger(ordinal) || ordinal < 2 || ordinal > 8) {
      throw new RunRequestError(422, "ordinal must be an integer from 2 to 8");
    }
    const { db, generations, machines } = this.services;
    return generations.withLifecycle(agentId, "exclusive", async () => {
      const agent = await db.getAgent(agentId);
      if (agent === null || agent.deleting_at) {
        throw new RunRequestError(404, "agent not found");
      }
      const result = await db.addInstance({ agentId, ordinal, caps });
      if ("refused" in result) {
        const [status, message] = ADD_REFUSALS[result.refused];
        throw new RunRequestError(status, message);
      }
      const added = result.instance;
      await machines.prepareInstanceHome(agent, added.id);
      generations.holdInstance(added.id);
      try {
        await db.setInstanceState(added.id, "ready");
      } finally {
        generations.releaseInstance(added.id);
      }
      return { ...added, state: "ready" };
    });
  }

  /**
   * Removes an idle instance other than the primary: held, its runs detached and its routines
   * paused in one transaction, then its processes stopped and its home removed, then its row. A
   * repeat is 404.
   */
  async remove(agentId: string, instanceId: string): Promise<void> {
    const { db, generations } = this.services;
    await generations.withLifecycle(agentId, "exclusive", async () => {
      const agent = await db.getAgent(agentId);
      if (agent === null) {
        throw new RunRequestError(404, "agent not found");
      }
      const instance = await db.getInstance(agentId, instanceId);
      if (instance === null) {
        throw new RunRequestError(404, "instance not found");
      }
      generations.holdInstance(instance.id);
      try {
        const refused = await db.detachInstance(agentId, instance.id);
        if (refused !== null) {
          const [status, message] = DETACH_REFUSALS[refused];
          throw new RunRequestError(status, message);
        }
        logOperationFailure(await this.finishRemoval(agent, instance.id, instance.machine_slot));
      } finally {
        generations.releaseInstance(instance.id);
      }
    });
  }

  /** Stops a removed instance's processes, removes its home, then its row. */
  private async finishRemoval(agent: AgentRow, instanceId: InstanceId, slot: number): Promise<OperationFailure | null> {
    const failure = await this.services.machines.removeInstanceHome(agent, instanceId, slot);
    await this.services.db.deleteInstanceRow(instanceId);
    return failure;
  }

  /**
   * At boot: an instance left `provisioning` is discarded, its home then its row; one left
   * `removing` resumes after its detach, its processes stopped and its home and row removed.
   */
  async resumeAll(): Promise<void> {
    const { db, generations } = this.services;
    for (const instance of await db.listUnsettledInstances()) {
      logOperationFailure(
        await generations.withLifecycle(instance.agent_id, "exclusive", () => this.settle(instance)),
      );
    }
  }

  /** Settles one unsettled instance; returns the failure that stopped it. */
  private async settle(instance: InstanceRow): Promise<OperationFailure | null> {
    try {
      const agent = await this.services.db.getAgent(instance.agent_id);
      if (agent === null) {
        return null;
      }
      return await this.finishRemoval(agent, instance.id, instance.machine_slot);
    } catch (error) {
      return {
        message: "instance settle failed",
        fields: { agent_id: instance.agent_id, machine_id: instance.machine_id, operation: `instance.${instance.state}` },
        error,
      };
    }
  }
}
