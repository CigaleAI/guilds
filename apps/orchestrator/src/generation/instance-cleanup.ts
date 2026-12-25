/**
 * Stopping instances' processes on their agent's machine and removing their homes. A stop counts
 * only once it is proven: by the runtime's proof line, or, from a runtime too old to print one, by
 * the machine's container being gone. A home is removed and a slot freed only after a proven stop,
 * since a surviving process would act in the next instance seated there.
 */
import type { AgentRow } from "../db/agents.js";
import type { InstanceId } from "../lib/instance-ids.js";
import type { AgentSeat, StopProof } from "../sandbox/index.js";
import { SandboxError, type SandboxHandle } from "../sandbox/sdk.js";
import type { MachineWorkspace } from "../sandbox/workspace.js";
import type { OperationFailure } from "./errors.js";
import type { AgentMachines, GenerationSandboxes } from "./machines.js";

/**
 * Why a stop a runtime could not prove keeps the instance's home and slot. It states only what
 * happens to the container; each operation says how it is finished.
 */
export const UNPROVEN_CLEANUP = "machine runtime cannot prove cleanup; its container is recycled once nothing on it generates";

/** What instance cleanup is run with. */
export type InstanceCleanupServices = {
  sandboxes: GenerationSandboxes;
  machines: Pick<
    AgentMachines,
    "workspace" | "agentSeats" | "cancelBrowserIdle" | "cancelAgentBrowserIdles" | "forgetTouched" | "closeConnections" | "machineChanged"
  >;
};

/** The stops and home removals of the instances of one loop's agents. */
export class InstanceCleanup {
  private readonly sandboxes: GenerationSandboxes;
  private readonly machines: InstanceCleanupServices["machines"];

  constructor(services: InstanceCleanupServices) {
    this.sandboxes = services.sandboxes;
    this.machines = services.machines;
  }

  /**
   * Stops the processes of every instance of the agent on its machine when it runs, and removes
   * their runtime files and their homes. Returns the failure of a stop that is not proven, with
   * every home kept, or of a home that could not be removed.
   */
  async removeAgent(agent: AgentRow): Promise<OperationFailure | null> {
    const failure = await this.stopAgent(agent);
    if (failure !== null) {
      return failure;
    }
    return this.removeAgentHomes(agent);
  }

  /**
   * Stops the processes of every instance of the agent on its machine when it runs and removes
   * their runtime files; every home stays. Returns the failure of a stop that is not proven.
   */
  async stopAgent(agent: AgentRow): Promise<OperationFailure | null> {
    this.machines.cancelAgentBrowserIdles(agent.id);
    this.machines.forgetTouched(agent.id);
    return this.purgeSeats(agent, await this.machines.agentSeats(agent));
  }

  /**
   * Removes the home of every instance of an agent whose processes stopped, closing its
   * connections. Returns the failure of the first home that could not be removed; it and the
   * homes after it stay.
   */
  async removeAgentHomes(agent: AgentRow): Promise<OperationFailure | null> {
    const workspace = await this.machines.workspace(agent.machine_id);
    for (const seat of await this.machines.agentSeats(agent)) {
      this.machines.cancelBrowserIdle(seat.instanceId);
      this.machines.closeConnections(seat.instanceId);
      const failure = await this.removeHome(workspace, agent, seat.instanceId);
      if (failure !== null) {
        return failure;
      }
    }
    return null;
  }

  /**
   * Stops the Chrome, CLI, and harness processes of one instance of the agent, at `seat`, on its
   * machine when it runs, then removes its runtime files and its home. Returns the failure of a
   * stop that is not proven, with the home kept, or of a home that could not be removed.
   */
  async removeInstanceHome(agent: AgentRow, seat: AgentSeat): Promise<OperationFailure | null> {
    this.machines.cancelBrowserIdle(seat.instanceId);
    this.machines.closeConnections(seat.instanceId);
    const failure = await this.purgeSeats(agent, [seat]);
    if (failure !== null) {
      return failure;
    }
    return this.removeHome(await this.machines.workspace(agent.machine_id), agent, seat.instanceId);
  }

  /**
   * Stops the processes of each seat and removes its runtime files on the agent's machine when it
   * runs. Every seat is tried. Returns the first failure of a stop that did not go through; else,
   * when the runtime proved no stop, the machine's container is recycled and the stops hold once
   * it is gone, and the failure that keeps the seats is returned while it still runs.
   */
  async purgeSeats(agent: AgentRow, seats: readonly AgentSeat[]): Promise<OperationFailure | null> {
    const sandbox = await this.sandboxes.connectRunning(agent.machine_id);
    if (sandbox === null) {
      return null;
    }
    let failure: OperationFailure | null = null;
    let unproven = false;
    for (const seat of seats) {
      const purged = await this.purgeSeat(sandbox, agent, seat);
      if (purged === "unverified") {
        unproven = true;
      } else if (purged !== "verified") {
        failure ??= purged;
      }
    }
    if (failure !== null || !unproven) {
      return failure;
    }
    return this.recycleUnproven(agent);
  }

  /** Stops one seat's processes; returns what the runtime proved, or the failure of a stop that did not go through. */
  private async purgeSeat(sandbox: SandboxHandle, agent: AgentRow, seat: AgentSeat): Promise<StopProof | OperationFailure> {
    try {
      return await this.sandboxes.purgeAgent(sandbox, seat);
    } catch (error) {
      return {
        message: "agent stop failed",
        fields: { agent_id: agent.id, instance_id: seat.instanceId, machine_id: agent.machine_id, operation: "agent.stop" },
        error,
      };
    }
  }

  /**
   * A runtime too old to prove its stops leaves only the container's end as proof: the machine's
   * container is recycled, now when no agent on it generates, else once the last generation ends.
   * Returns null once it is gone, else the failure that keeps the seats.
   */
  private async recycleUnproven(agent: AgentRow): Promise<OperationFailure | null> {
    await this.machines.machineChanged(agent.machine_id);
    if ((await this.sandboxes.connectRunning(agent.machine_id)) === null) {
      return null;
    }
    return {
      message: UNPROVEN_CLEANUP,
      fields: { agent_id: agent.id, machine_id: agent.machine_id, operation: "agent.stop" },
      error: new SandboxError(UNPROVEN_CLEANUP),
    };
  }

  /** Removes one instance's home; returns the failure of a removal that did not go through. */
  private async removeHome(workspace: MachineWorkspace, agent: AgentRow, instanceId: InstanceId): Promise<OperationFailure | null> {
    try {
      await workspace.remove(instanceId);
      return null;
    } catch (error) {
      return {
        message: "home removal failed",
        fields: { agent_id: agent.id, instance_id: instanceId, machine_id: agent.machine_id, operation: "home.remove" },
        error,
      };
    }
  }
}
