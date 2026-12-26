/**
 * Moving an agent, every instance with it, to another machine of its organisation under the
 * agent's exclusive lifecycle lock, and finishing at boot the moves a restart cut off. The database
 * records a move until every home is on the target machine.
 */
import type { AgentMove } from "../db/instances.js";
import type { AgentMoveWorker } from "../db/schema/index.js";
import type { AgentMoveLimits } from "../machines/placement.js";
import type { AgentSeat } from "../sandbox/index.js";
import { sameWorker, type MachineWorkspace, type WorkerIdentity } from "../sandbox/workspace.js";
import type { ActiveGenerations } from "./active-generations.js";
import { logOperationFailure, RunRequestError, type OperationFailure } from "./errors.js";
import type { InstanceCleanup } from "./instance-cleanup.js";
import type { AgentMachines, AgentMachinesDatabase } from "./machines.js";

/** The worker a move's homes are on, as its `agent_moves` row records it. */
export function moveWorker(identity: WorkerIdentity): AgentMoveWorker {
  return { provider: identity.hostId, id: `${identity.generation}/${identity.volume}` };
}

/** What agent moves are run with. */
export type AgentMovesServices = {
  db: AgentMachinesDatabase;
  machines: Pick<AgentMachines, "workspace" | "agentSeats" | "forgetTouched" | "cancelAgentBrowserIdles" | "cancelBrowserIdle">;
  cleanup: Pick<InstanceCleanup, "purgeSeats">;
  generations: ActiveGenerations;
};

/** The moves of the agents of one loop between the machines they run on. */
export class AgentMoves {
  private readonly db: AgentMachinesDatabase;
  private readonly machines: AgentMovesServices["machines"];
  private readonly cleanup: AgentMovesServices["cleanup"];
  private readonly generations: ActiveGenerations;

  constructor(services: AgentMovesServices) {
    this.db = services.db;
    this.machines = services.machines;
    this.cleanup = services.cleanup;
    this.generations = services.generations;
  }

  /**
   * Moves an agent, every instance with it, to another machine of its organisation. Both machines
   * must keep their directories under one workspace root. Every instance's processes stop on the
   * machine it leaves; a stop that is not proven refuses the move with 503, nothing moved and
   * nothing recorded, so only an explicit retry moves the agent. The database moves next, so the
   * target's slots are held by the instances' own rows and the move is recorded; then each home
   * moves; then the move ends. A move cut off after the database moved is resumed: by the next
   * move of the agent, or at boot.
   */
  async moveAgent(
    agentId: string,
    machineId: string,
    limits: AgentMoveLimits = {},
  ): Promise<void> {
    await this.generations.withLifecycle(agentId, "exclusive", () => this.moveAgentLocked(agentId, machineId, limits));
  }

  /** Moves the agent under its exclusive lifecycle lock. */
  private async moveAgentLocked(agentId: string, machineId: string, limits: AgentMoveLimits): Promise<void> {
    const pending = (await this.db.listAgentMoves()).find((move) => move.agentId === agentId);
    if (pending) {
      await this.finishMoveLocked(pending);
    }
    const agent = await this.db.getAgent(agentId);
    if (agent === null) {
      throw new RunRequestError(404, "agent not found");
    }
    const from = agent.machine_id;
    if (from === machineId) {
      return;
    }
    await this.assertSeatsSettled(agentId);
    const seats = await this.machines.agentSeats(agent);
    const { source } = await this.assertMovable(agentId, from, machineId, seats);
    this.generations.holdAgent(agentId);
    this.machines.forgetTouched(agentId);
    try {
      this.machines.cancelAgentBrowserIdles(agentId);
      for (const seat of seats) {
        this.machines.cancelBrowserIdle(seat.instanceId);
      }
      const failure = await this.cleanup.purgeSeats(agent, seats);
      if (failure !== null) {
        logOperationFailure(failure);
        throw new RunRequestError(
          503,
          `could not stop the agent's processes (${failure.message}); it was not moved: retry the move`,
        );
      }
      const moved = await this.db.moveAgent(agentId, machineId, { ...limits, worker: moveWorker(source.identity) });
      if (moved === null) {
        throw new RunRequestError(404, "agent not found");
      }
      await this.finishMoveLocked({ agentId, fromMachineId: from, toMachineId: machineId, worker: moveWorker(source.identity) });
    } finally {
      this.generations.releaseAgent(agentId);
    }
  }

  /**
   * Moves each instance's home from the source machine's folder into the target's, then ends the
   * move. A home already on the target with its source gone moved before a cut-off and is
   * skipped. Refused, the move left recorded, when the worker is not the one the move names.
   */
  private async finishMoveLocked(move: AgentMove): Promise<void> {
    const source = await this.machines.workspace(move.fromMachineId);
    const target = await this.machines.workspace(move.toMachineId);
    const worker = moveWorker(source.identity);
    if (worker.provider !== move.worker.provider || worker.id !== move.worker.id || !sameWorker(source.identity, target.identity)) {
      throw new RunRequestError(409, "the move's homes are on another worker");
    }
    for (const instance of await this.db.listInstances(move.agentId)) {
      if (await target.hasHome(instance.id)) {
        if (await source.hasHome(instance.id)) {
          throw new RunRequestError(409, "both machines hold a home for this instance");
        }
        continue;
      }
      await source.move(instance.id, move.toMachineId);
    }
    await this.db.finishAgentMove(move.agentId);
  }

  /**
   * At boot, resumes every move the database records: its homes move, then it ends. A move whose
   * worker is gone or replaced stays recorded, its instances `moving`, and is logged.
   */
  async resumeMoves(): Promise<void> {
    for (const move of await this.db.listAgentMoves()) {
      logOperationFailure(await this.resumeMove(move));
    }
  }

  /** Finishes one recorded move under the agent's lifecycle lock; returns the failure that stopped it. */
  private async resumeMove(move: AgentMove): Promise<OperationFailure | null> {
    try {
      await this.generations.withLifecycle(move.agentId, "exclusive", () => this.finishMoveLocked(move));
      return null;
    } catch (error) {
      return {
        message: "agent move resume failed",
        fields: { agent_id: move.agentId, machine_id: move.toMachineId, operation: "agent.move" },
        error,
      };
    }
  }

  /**
   * Refuses a move, before any process stops, while an instance is still being added or removed:
   * the move would seat it `moving` and then `ready`, turning a detached instance runnable again.
   */
  private async assertSeatsSettled(agentId: string): Promise<void> {
    const unsettled = (await this.db.listInstances(agentId)).find((instance) => UNSETTLED_STATES.has(instance.state));
    if (unsettled) {
      throw new RunRequestError(409, `an instance of this agent is ${unsettled.state}; retry its add or removal first`);
    }
  }

  /** Refuses a move of a busy agent, across hosts, or onto a home of one of its instances already there. */
  private async assertMovable(
    agentId: string,
    from: string,
    to: string,
    seats: readonly AgentSeat[],
  ): Promise<{ source: MachineWorkspace; target: MachineWorkspace }> {
    if (this.generations.isAgentBusy(agentId)) {
      throw new RunRequestError(409, "agent is already generating");
    }
    const source = await this.machines.workspace(from);
    const target = await this.machines.workspace(to);
    if (!sameWorker(source.identity, target.identity)) {
      throw new RunRequestError(409, "the machines keep their homes on different hosts");
    }
    for (const seat of seats) {
      if (await target.hasHome(seat.instanceId)) {
        throw new RunRequestError(409, "the target machine already holds a home for this agent");
      }
    }
    return { source, target };
  }
}

/** Instance states a move must wait out: an add or a removal under way. */
const UNSETTLED_STATES: ReadonlySet<string> = new Set(["provisioning", "removing"]);
