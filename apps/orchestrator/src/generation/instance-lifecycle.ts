/**
 * Adding, stopping and removing an agent's instances, each under the agent's exclusive lifecycle lock, and
 * finishing at boot what a restart cut off. An added instance is `provisioning` until its home is
 * made; a removed one is `removing` from the moment its runs are detached until its row goes.
 */
import { writeLog } from "../observability/log.js";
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
import type { ActiveGenerations } from "./active-generations.js";
import { logOperationFailure, RunRequestError, type OperationFailure } from "./errors.js";
import type { AgentMachines } from "./machines.js";
import type { InstanceRuntimes } from "./runtimes.js";

/** What a run whose instance was removed answers to Resume, a message, a wake-up, or a turn's diff. */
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
  machines: Pick<AgentMachines, "prepareInstanceHome" | "removeInstanceHome" | "copyBrowserProfile">;
  generations: ActiveGenerations;
  runtimes: Pick<InstanceRuntimes, "stop" | "isUnread">;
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

/** What an operator copies from one instance of an agent into another. */
export type LoginCopy = {
  source: string;
  destination: string;
  /** The whole browser profile, which replaces the destination's. */
  browser: boolean;
  /** Harness logins by harness name; none is copied until its copy is verified against its provider. */
  harnesses: readonly string[];
};

/** An added instance, and whether the primary's browser profile was copied into it. */
export type AddedInstance = InstanceRow & { logins: "copied" | "failed" | "none" };

export class InstanceLifecycle {
  constructor(private readonly services: InstanceLifecycleServices) {}

  /**
   * Adds an instance at `ordinal`: its row `provisioning`, then its home
   * made empty, then `ready`, and waiters signalled. A repeat at a taken ordinal is 409. An add
   * that fails once its row is in is discarded, home then row, so its ordinal is free
   * for a repeat; one whose discard fails too stays `provisioning` for a removal or the next boot.
   */
  async add(agentId: string, ordinal: number, caps: InstanceCaps, copyLogins = false): Promise<AddedInstance> {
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
      generations.holdInstance(added.id);
      try {
        await machines.prepareInstanceHome(agent, added);
        let logins: AddedInstance["logins"] = "none";
        if (copyLogins && agent.config.browser === true) {
          const failure = await this.copyPrimaryProfile(agent, added);
          logOperationFailure(failure);
          logins = failure === null ? "copied" : "failed";
        }
        await db.setInstanceState(added.id, "ready");
        return { ...added, state: "ready", logins };
      } catch (error) {
        logOperationFailure(await this.discard(agent, added));
        throw error;
      } finally {
        generations.releaseInstance(added.id);
      }
    });
  }

  /** Discards an instance whose add failed, its home then its row; returns the failure that stopped it. */
  private async discard(agent: AgentRow, added: InstanceRow): Promise<OperationFailure | null> {
    try {
      return await this.finishRemoval(agent, added);
    } catch (error) {
      return {
        message: "instance discard failed",
        fields: { agent_id: agent.id, instance_id: added.id, machine_id: added.machine_id, operation: "instance.add" },
        error,
      };
    }
  }

  /**
   * Copies the primary's browser profile into an instance being added, the primary held for the
   * copy. Returns the failure that stopped it; the added home is then left as it was made, empty.
   */
  private async copyPrimaryProfile(agent: AgentRow, added: InstanceRow): Promise<OperationFailure | null> {
    const { generations, machines } = this.services;
    try {
      generations.holdInstance(agent.instance_id);
      try {
        await machines.copyBrowserProfile(
          agent,
          { id: agent.instance_id, home_machine_id: agent.home_machine_id },
          added,
        );
      } finally {
        generations.releaseInstance(agent.instance_id);
      }
      return null;
    } catch (error) {
      return {
        message: "login copy failed",
        fields: { agent_id: agent.id, instance_id: added.id, machine_id: agent.machine_id, operation: "instance.copy_logins" },
        error,
      };
    }
  }

  /**
   * Replaces one instance's browser profile with another's, both instances idle, held, and
   * stopped. Harness logins are refused: a copied file is not proof the provider
   * still accepts the login on two homes, so each instance signs in on its own until a harness's
   * copy is verified. A failed copy leaves the destination as it was.
   */
  async copyLogins(agentId: string, copy: LoginCopy): Promise<void> {
    if (copy.harnesses.length > 0) {
      throw new RunRequestError(422, "harness logins are not copied yet; sign in on each instance");
    }
    if (!copy.browser) {
      throw new RunRequestError(422, "nothing to copy");
    }
    if (copy.source === copy.destination) {
      throw new RunRequestError(422, "an instance does not copy from itself");
    }
    const { db, generations, machines } = this.services;
    await generations.withLifecycle(agentId, "exclusive", async () => {
      const agent = await db.getAgent(agentId);
      if (agent === null || agent.deleting_at) {
        throw new RunRequestError(404, "agent not found");
      }
      if (agent.config.browser !== true) {
        throw new RunRequestError(409, "the agent has no browser");
      }
      const source = await db.getInstance(agentId, copy.source);
      const destination = await db.getInstance(agentId, copy.destination);
      if (source?.state !== "ready" || destination?.state !== "ready") {
        throw new RunRequestError(404, "instance not found");
      }
      generations.holdInstance(source.id);
      try {
        generations.holdInstance(destination.id);
        try {
          await machines.copyBrowserProfile(agent, source, destination);
        } finally {
          generations.releaseInstance(destination.id);
        }
      } finally {
        generations.releaseInstance(source.id);
      }
    });
  }

  /**
   * Stops an idle instance: its container is removed, its home kept, and its next work starts it
   * again. A stop that does not go through is 503, for a repeat to finish.
   */
  async stop(agentId: string, instanceId: string): Promise<void> {
    const { db, generations, runtimes } = this.services;
    await generations.withLifecycle(agentId, "exclusive", async () => {
      const instance = await db.getInstance(agentId, instanceId);
      if (instance === null) {
        throw new RunRequestError(404, "instance not found");
      }
      generations.holdInstance(instance.id);
      try {
        const failure = await runtimes.stop({ agentId, instanceId: instance.id, machineId: instance.machine_id });
        if (failure !== null) {
          logOperationFailure(failure);
          throw new RunRequestError(503, "the instance did not stop; try again");
        }
      } finally {
        generations.releaseInstance(instance.id);
      }
    });
  }

  /**
   * Removes an idle instance other than the primary, one left `provisioning` by a failed add
   * included: held, its runs detached and its routines paused in one transaction, then stopped, its
   * home removed, then its row. A stop that does not go through, or a home that is not removed, is 503, the instance left `removing`
   * with its row: a repeat or the next boot retries the removal, and nothing else does.
   * A repeat after the row went is 404.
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
        writeLog("info", "instance detached: its runs ended, its wake-ups cancelled, its routines paused", {
          agent_id: agentId,
          instance_id: instance.id,
          machine_id: instance.machine_id,
          operation: "instance.remove",
        });
        const failure = await this.finishRemoval(agent, instance);
        if (failure !== null) {
          logOperationFailure(failure);
          throw new RunRequestError(
            503,
            `could not finish removing the instance (${failure.message}); removal will retry on a repeat or at the next startup`,
          );
        }
      } finally {
        generations.releaseInstance(instance.id);
      }
    });
  }

  /**
   * Stops a removed instance, removes its home, then its row. A stop that does not go
   * through, or a home that is not removed, returns its failure with the row kept for a retry.
   */
  private async finishRemoval(agent: AgentRow, instance: InstanceRow): Promise<OperationFailure | null> {
    const failure = await this.services.machines.removeInstanceHome(agent, instance);
    if (failure !== null) {
      return failure;
    }
    await this.services.db.deleteInstanceRow(instance.id);
    return null;
  }

  /**
   * At boot: an instance left `provisioning` is discarded, its home then its row; one left
   * `removing` resumes after its detach, stopped and its home and row removed. One
   * that does not stop stays as it was, home and row, for the next boot.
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
      const fields = { agent_id: instance.agent_id, instance_id: instance.id, machine_id: instance.machine_id };
      if (this.services.runtimes.isUnread(instance.home_machine_id)) {
        writeLog("warn", `instance left ${instance.state} waits for a boot that reads its host`, { ...fields, operation: `instance.${instance.state}` });
        return null;
      }
      writeLog("info", `instance left ${instance.state} is finished at boot`, { ...fields, operation: `instance.${instance.state}` });
      return await this.finishRemoval(agent, instance);
    } catch (error) {
      return {
        message: "instance settle failed",
        fields: {
          agent_id: instance.agent_id,
          instance_id: instance.id,
          machine_id: instance.machine_id,
          operation: `instance.${instance.state}`,
        },
        error,
      };
    }
  }
}
