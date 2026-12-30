/**
 * Stopping an agent's instances and removing their homes. A home is removed only once its
 * instance's container is gone, and once a reconciliation read the host that stores it: a container
 * that serves the whole machine mounts every home there, and reading the host is what removes it.
 */
import type { AgentRow } from "../db/agents.js";
import type { OperationFailure } from "./errors.js";
import type { AgentMachines, InstanceHome } from "./machines.js";
import type { InstanceRuntimes } from "./runtimes.js";
import { SandboxError } from "../sandbox/sdk.js";

/** What instance cleanup is run with. */
export type InstanceCleanupServices = {
  runtimes: Pick<InstanceRuntimes, "stop" | "isUnread">;
  machines: Pick<AgentMachines, "workspace" | "instanceHomes" | "closeConnections">;
};

/** The stops and home removals of the instances of one loop's agents. */
export class InstanceCleanup {
  constructor(private readonly services: InstanceCleanupServices) {}

  /**
   * Stops every instance of the agent and removes their homes. Returns the failure of a stop that
   * did not go through, with every home kept, or of a home that could not be removed.
   */
  async removeAgent(agent: AgentRow): Promise<OperationFailure | null> {
    const failure = await this.stopAgent(agent);
    if (failure !== null) {
      return failure;
    }
    return this.removeAgentHomes(agent);
  }

  /** Stops every instance of the agent, each one tried; every home stays. Returns the first failure. */
  async stopAgent(agent: AgentRow): Promise<OperationFailure | null> {
    let failure: OperationFailure | null = null;
    for (const seat of await this.services.machines.instanceHomes(agent)) {
      const stopped = await this.services.runtimes.stop(seat);
      failure ??= stopped;
    }
    return failure;
  }

  /**
   * Removes the home of every instance of an agent whose instances stopped, closing its
   * connections. Returns the failure of the first home that could not be removed; it and the
   * homes after it stay.
   */
  async removeAgentHomes(agent: AgentRow): Promise<OperationFailure | null> {
    for (const home of await this.services.machines.instanceHomes(agent)) {
      this.services.machines.closeConnections(home.instanceId);
      const failure = await this.removeHome(home);
      if (failure !== null) {
        return failure;
      }
    }
    return null;
  }

  /**
   * Stops one instance, then removes its home. Returns the failure of a stop that did
   * not go through, with the home kept, or of a home that could not be removed.
   */
  async removeInstanceHome(home: InstanceHome): Promise<OperationFailure | null> {
    const { machines, runtimes } = this.services;
    machines.closeConnections(home.instanceId);
    const failure = await runtimes.stop(home);
    return failure ?? this.removeHome(home);
  }

  /**
   * Removes one instance's home; returns the failure of a removal that did not go through. A home
   * on a host the last reconciliation did not read stays.
   */
  private async removeHome({ agentId, instanceId, homeMachineId }: InstanceHome): Promise<OperationFailure | null> {
    try {
      if (this.services.runtimes.isUnread(homeMachineId)) {
        throw new SandboxError("the host of the home was not read, and a container may still mount the home");
      }
      await (await this.services.machines.workspace(homeMachineId)).remove(instanceId);
      return null;
    } catch (error) {
      return {
        message: "home removal failed",
        fields: { agent_id: agentId, instance_id: instanceId, machine_id: homeMachineId, operation: "home.remove" },
        error,
      };
    }
  }
}
