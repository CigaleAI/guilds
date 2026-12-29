/**
 * Memory pressure on the instances: a process the kernel ended in an instance's container for
 * memory is noticed, shown on the run whose turn the container last ran, and its container is
 * replaced once the instance is free. The kernel ends one process and leaves the container up, and
 * nothing in the container tells which process it was, so none that had one ended is used again.
 */
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import { getRuntime, recordMemoryKills, type RuntimeRow } from "../db/runtimes.js";
import type { InstanceId } from "../lib/instance-ids.js";
import { within } from "../lib/within.js";
import { memoryLabel } from "../machines/index.js";
import { errorName, writeLog } from "../observability/log.js";
import { reachedOwnCeiling, readContainerMemory, type ContainerMemory } from "../sandbox/memory.js";
import { logOperationFailure, MemoryKillError, type OperationFailure } from "./errors.js";
import type { RunEventBus, RunGeneration } from "./events.js";
import type { GenerationSandboxes } from "./machines.js";
import type { InstanceRuntimes } from "./runtimes.js";

/** How long a look waits for a container to be reached and to tell its memory: a turn's end waits as long. */
const LOOK_MS = 10_000;

/** The operation of the run error that says a process of the run's instance was ended for memory. */
const MEMORY_OPERATION = "memory.full";

/** The db/ functions memory pressure is noticed through. */
export type MemoryPressureDatabase = {
  getRuntime: BoundQuery<typeof getRuntime>;
  recordMemoryKills: BoundQuery<typeof recordMemoryKills>;
};

/** The db/ functions memory pressure is noticed through, on `db`. */
export function memoryPressureDatabase(db: Queryable): MemoryPressureDatabase {
  return {
    getRuntime: bindQuery(db, getRuntime),
    recordMemoryKills: bindQuery(db, recordMemoryKills),
  };
}

/** What memory pressure is noticed with, built once by the loop. */
export type MemoryPressureServices = {
  db: MemoryPressureDatabase;
  sandboxes: Pick<GenerationSandboxes, "connectRunning">;
  runtimes: Pick<InstanceRuntimes, "replaceInstance" | "listReadRuntimes">;
  events: Pick<RunEventBus, "recordError">;
};

/** Processes ended for memory in an instance's container: its memory then, and the machine whose pool it is in. */
export type MemoryKill = { memory: ContainerMemory; machineName: string };

/** Which limit ended a process, in words, with what the container held when it was not its own. */
export function memoryKillCause({ memory, machineName }: MemoryKill): string {
  const ceiling = memoryLabel(memory.ceilingMib);
  if (reachedOwnCeiling(memory)) {
    return `the instance reached its ${ceiling} ceiling`;
  }
  const held = memory.peakMib === null ? "" : ` (the instance held at most ${memoryLabel(memory.peakMib)} of its ${ceiling})`;
  return `its machine ${machineName} reached its limit${held}`;
}

/** A turn, and the creation of the container it ran in. */
type ContainerTurn = { creation: string; turn: RunGeneration };

export class MemoryPressure {
  /** The turn each instance's container last ran, by instance id. */
  private readonly turns = new Map<string, ContainerTurn>();

  constructor(
    private readonly services: MemoryPressureServices,
    /** How long a look waits for a container, which a full one may not answer in. */
    private readonly lookMs: number = LOOK_MS,
  ) {}

  /** Keeps `turn` as the one the instance's container last ran, which the processes ended in it are shown on. */
  async followTurn(instanceId: InstanceId, turn: RunGeneration): Promise<void> {
    const row = await this.services.db.getRuntime(instanceId);
    if (row !== null) {
      const { runId, generation, log } = turn;
      this.turns.set(instanceId, { creation: row.creation, turn: { runId, generation, log } });
    }
  }

  /**
   * Claims the processes ended in the instance's running container that nobody claimed yet, and has
   * the container replaced once the instance is free; null when there are none. Of several calls at
   * once, one gets them.
   */
  async claimKill(instanceId: InstanceId): Promise<MemoryKill | null> {
    const row = await this.services.db.getRuntime(instanceId);
    return row === null ? null : this.claimKillIn(row);
  }

  /**
   * The memory of the running container a row records; null when it records none, or when the
   * container that runs is of another creation, as one a start is replacing.
   */
  private async readMemory(row: RuntimeRow): Promise<ContainerMemory | null> {
    const key = { instanceId: row.instance_id, machineId: row.machine_id };
    const running = row.state === "running" ? await this.services.sandboxes.connectRunning(key) : null;
    return running?.creation === row.creation ? readContainerMemory(running.sandbox) : null;
  }

  private async claimKillIn(row: RuntimeRow): Promise<MemoryKill | null> {
    const { db, runtimes } = this.services;
    const { instance_id: instanceId, creation } = row;
    const memory = await within(this.readMemory(row), this.lookMs, "the read of a container's memory");
    if (memory === null) {
      return null;
    }
    const machineName = await db.recordMemoryKills({ instance_id: instanceId, creation }, memory.kills);
    if (machineName === null) {
      return null;
    }
    await runtimes.replaceInstance(instanceId);
    return { memory, machineName };
  }

  /**
   * Shows the processes ended in the instance's container since the last look on the run of the turn
   * the container last ran, or in the log alone when this process followed no turn in it. Returns
   * the failure of a look that did not go through.
   */
  async check(instanceId: InstanceId): Promise<OperationFailure | null> {
    try {
      const row = await this.services.db.getRuntime(instanceId);
      const kill = row === null ? null : await this.claimKillIn(row);
      if (row !== null && kill !== null) {
        await this.show(row, new MemoryKillError(memoryKillCause(kill)));
      }
      return null;
    } catch (error) {
      return { message: "memory check failed", fields: { instance_id: instanceId, operation: "memory.check" }, error };
    }
  }

  private async show(row: RuntimeRow, kill: MemoryKillError): Promise<void> {
    const last = this.turns.get(row.instance_id);
    if (last?.creation === row.creation) {
      await this.services.events.recordError(last.turn, MEMORY_OPERATION, kill);
      return;
    }
    writeLog("error", kill.message, {
      agent_id: row.agent_id,
      instance_id: row.instance_id,
      machine_id: row.machine_id,
      operation: MEMORY_OPERATION,
      error_type: errorName(kill),
    }, kill);
  }

  /** Checks every running instance on the hosts the last reconciliation read, all at once, so one that does not answer holds up no other. */
  async checkRunning(): Promise<void> {
    const running = (await this.services.runtimes.listReadRuntimes()).filter((row) => row.state === "running");
    const failures = await Promise.all(running.map((row) => this.check(row.instance_id)));
    failures.forEach((failure) => logOperationFailure(failure, "warn"));
  }
}
