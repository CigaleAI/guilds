/**
 * The containers instances run in, one each: started for work, stopped once idle, and settled
 * against what the sandbox provider lists. The database keeps a row per container from before it is
 * created until it is confirmed gone, so a process that stops in between leaves a row the next one
 * settles. Whatever starts, stops, or settles one instance runs alone, in the order it came.
 */
import type { AgentRow } from "../db/agents.js";
import { listMachineIds } from "../db/machines.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import { deleteRuntime, getRuntime, listRuntimes, saveRuntime, type RuntimeRow } from "../db/runtimes.js";
import { newId } from "../lib/ids.js";
import { asAgentId, isInstanceId, type InstanceId } from "../lib/instance-ids.js";
import { KeyedLock } from "../lib/lock.js";
import { agentNeedsOf, instanceCeiling } from "../machines/index.js";
import { writeLog } from "../observability/log.js";
import { machineSpec, type ContainerListing, type MachineSpec, type RuntimeContainer, type RuntimeSpec } from "../sandbox/runtime.js";
import type { SandboxHandle } from "../sandbox/sdk.js";
import type { ActiveGenerations } from "./active-generations.js";
import { logOperationFailure, type OperationFailure } from "./errors.js";
import { IdleTimers } from "./idle.js";
import type { GenerationSandboxes } from "./machines.js";

/** How long after one reconciliation the next runs. */
const RECONCILE_INTERVAL_MS = 60_000;

/** The db/ functions the instances' containers are recorded through. */
export type InstanceRuntimesDatabase = {
  getRuntime: BoundQuery<typeof getRuntime>;
  listRuntimes: BoundQuery<typeof listRuntimes>;
  saveRuntime: BoundQuery<typeof saveRuntime>;
  deleteRuntime: BoundQuery<typeof deleteRuntime>;
  listMachineIds: BoundQuery<typeof listMachineIds>;
};

/** The db/ functions the instances' containers are recorded through, on `db`. */
export function instanceRuntimesDatabase(db: Queryable): InstanceRuntimesDatabase {
  return {
    getRuntime: bindQuery(db, getRuntime),
    listRuntimes: bindQuery(db, listRuntimes),
    saveRuntime: bindQuery(db, saveRuntime),
    deleteRuntime: bindQuery(db, deleteRuntime),
    listMachineIds: bindQuery(db, listMachineIds),
  };
}

/** What the instances' containers are run with. */
export type InstanceRuntimesServices = {
  db: InstanceRuntimesDatabase;
  sandboxes: Pick<GenerationSandboxes, "ensure" | "connectRunning" | "destroy" | "listContainers" | "removeContainer">;
  generations: Pick<ActiveGenerations, "isInstanceClaimed" | "withLifecycle">;
};

/** An instance a stop names: its agent, and the machine whose pool its container is in when no row says. */
export type RuntimeSeat = { agentId: string; instanceId: InstanceId; machineId: string };

/** What a change was made to: a machine, or an agent. */
export type RuntimeChange = { machineId: string } | { agentId: string };

/** The machine an agent row sits on, as the pool its instances' containers belong to. */
function agentMachine(agent: AgentRow): MachineSpec {
  return machineSpec({
    id: agent.machine_id,
    org_id: agent.org_id,
    box: agent.machine_box,
    // A numeric column reads as text.
    cpu: agent.machine_cpu === null ? null : Number(agent.machine_cpu),
    memory_mib: agent.machine_memory_mib,
  });
}

/** What the container of the instance `agent` was loaded as is created from. */
export function runtimeSpec(agent: AgentRow): RuntimeSpec {
  const machine = agentMachine(agent);
  const ceiling = instanceCeiling(agentNeedsOf(agent.config), { cpu: machine.cpu, memory_mib: machine.memoryMib });
  return {
    agentId: asAgentId(agent.id),
    instanceId: agent.instance_id,
    machine,
    homeMachineId: agent.home_machine_id,
    cpu: ceiling.cpu,
    memoryMib: ceiling.memory_mib,
  };
}

/** Whether `held`, the containers listed for an instance, are the one its row records, running. */
function isRecorded(row: RuntimeRow, held: readonly RuntimeContainer[]): boolean {
  const [container, ...others] = held;
  return row.state !== "stopping" && others.length === 0
    && container !== undefined && container.running && container.creation === row.creation;
}

export class InstanceRuntimes {
  /** Each running instance's idle stop, by instance id. */
  readonly idle: IdleTimers;
  private readonly db: InstanceRuntimesDatabase;
  private readonly sandboxes: InstanceRuntimesServices["sandboxes"];
  private readonly generations: InstanceRuntimesServices["generations"];
  private readonly locks = new KeyedLock();
  /** Instances whose container no longer fits a change made while they generated. */
  private readonly stale = new Set<string>();

  constructor(services: InstanceRuntimesServices, idleTimeoutMs: number) {
    this.db = services.db;
    this.sandboxes = services.sandboxes;
    this.generations = services.generations;
    this.idle = new IdleTimers(idleTimeoutMs);
  }

  /**
   * The instance's container, running: the one it has, else a new one. One that no longer fits
   * the instance's size or image is replaced; one in the pool of the machine the agent left is
   * kept until it stops. A start that does not go through leaves the container `unknown`, for the
   * next start or reconciliation to settle.
   */
  async start(agent: AgentRow): Promise<SandboxHandle> {
    return this.locks.run(agent.instance_id, () => this.startLocked(agent));
  }

  private async startLocked(agent: AgentRow): Promise<SandboxHandle> {
    const row = await this.db.getRuntime(agent.instance_id);
    const kept = row !== null && row.machine_id !== agent.machine_id ? await this.leftRunning(row) : null;
    if (kept !== null) {
      return kept;
    }
    const runtime = await this.recordStart(agent, row);
    try {
      const { sandbox, creation } = await this.sandboxes.ensure(runtimeSpec(agent), runtime.creation);
      await this.db.saveRuntime({ ...runtime, state: "running", creation });
      this.stale.delete(agent.instance_id);
      return sandbox;
    } catch (error) {
      await this.db.saveRuntime({ ...runtime, state: "unknown" });
      throw error;
    }
  }

  /**
   * Removes the container `row` records when it is in another machine's pool or a change made it
   * stale, and records the start, a running container left as it is. Returns what is recorded.
   */
  private async recordStart(agent: AgentRow, row: RuntimeRow | null): Promise<Omit<RuntimeRow, "state" | "agent_id">> {
    const { instance_id: instanceId, machine_id: machineId } = agent;
    const moved = row !== null && row.machine_id !== machineId;
    if (row !== null && (moved || this.stale.has(instanceId))) {
      await this.sandboxes.destroy({ instanceId, machineId: row.machine_id });
    }
    const runtime = { instance_id: instanceId, machine_id: machineId, creation: row?.creation ?? newId("rt") };
    if (row?.state !== "running" || moved) {
      await this.db.saveRuntime({ ...runtime, state: "starting" });
    }
    return runtime;
  }

  /** The container in the pool of the machine the agent left, when it still runs and no change made it stale. */
  private async leftRunning(row: RuntimeRow): Promise<SandboxHandle | null> {
    return row.state !== "running" || this.stale.has(row.instance_id)
      ? null
      : this.sandboxes.connectRunning({ instanceId: row.instance_id, machineId: row.machine_id });
  }

  /** The instance's container as it runs; null for a stopped instance. */
  async connect(agent: Pick<AgentRow, "instance_id">): Promise<SandboxHandle | null> {
    const row = await this.db.getRuntime(agent.instance_id);
    return row === null
      ? null
      : this.sandboxes.connectRunning({ instanceId: row.instance_id, machineId: row.machine_id });
  }

  /**
   * Stops the instance, whatever it does: its container is gone when this returns null. The
   * provider is asked even when no container is recorded, since what follows a stop deletes the
   * home. Returns the failure of a stop that did not go through.
   */
  async stop(seat: RuntimeSeat): Promise<OperationFailure | null> {
    return this.locks.run(seat.instanceId, async () => this.stopLocked(seat, await this.db.getRuntime(seat.instanceId)));
  }

  /** Stops the instance unless it is claimed or stopped. Returns the failure of a stop that did not go through. */
  async stopUnlessClaimed(instanceId: string): Promise<OperationFailure | null> {
    return this.locks.run(instanceId, async () => {
      const row = isInstanceId(instanceId) ? await this.db.getRuntime(instanceId) : null;
      // Read last: a generation that claims the instance from here on starts its container after this stop.
      if (row === null || this.generations.isInstanceClaimed(instanceId)) {
        return null;
      }
      return this.stopLocked({ agentId: row.agent_id, instanceId: row.instance_id, machineId: row.machine_id }, row);
    });
  }

  private async stopLocked(seat: RuntimeSeat, row: RuntimeRow | null): Promise<OperationFailure | null> {
    const { agentId, instanceId } = seat;
    const machineId = row?.machine_id ?? seat.machineId;
    this.idle.cancel(instanceId);
    if (row !== null) {
      await this.db.saveRuntime({ ...row, state: "stopping" });
    }
    try {
      await this.sandboxes.destroy({ instanceId, machineId });
    } catch (error) {
      if (row !== null) {
        await this.db.saveRuntime({ ...row, state: "unknown" });
      }
      return {
        message: "instance stop failed",
        fields: { agent_id: agentId, instance_id: instanceId, machine_id: machineId, operation: "instance.stop" },
        error,
      };
    }
    await this.db.deleteRuntime(instanceId);
    this.stale.delete(instanceId);
    return null;
  }

  /** Stops the running instances of a machine, or of an agent, that a change no longer fits. */
  async replace(changed: RuntimeChange): Promise<void> {
    const rows = (await this.db.listRuntimes()).filter((row) =>
      "machineId" in changed ? row.machine_id === changed.machineId : row.agent_id === changed.agentId);
    for (const { instance_id: instanceId } of rows) {
      this.stale.add(instanceId);
      logOperationFailure(await this.stopUnlessClaimed(instanceId));
    }
  }

  /** An instance whose generation ended: it stops when a change meanwhile no longer fits it, and counts down to its idle stop otherwise. */
  release(agentId: string, instanceId: string): void {
    if (this.stale.has(instanceId)) {
      void this.stopUnlessClaimed(instanceId).then(logOperationFailure);
    } else {
      this.armIdle(agentId, instanceId);
    }
  }

  /**
   * Arms the instance's idle stop: it stops after the idle timeout without work or input. The stop
   * takes the agent's exclusive lifecycle lock, so it never runs across a browser or terminal
   * start; one that input made stale while it waited for the lock stops nothing.
   */
  armIdle(agentId: string, instanceId: string): void {
    this.idle.arm(instanceId, (armed) =>
      this.generations.withLifecycle(agentId, "exclusive", async () =>
        armed.aborted ? null : this.stopUnlessClaimed(instanceId)));
  }

  /** Operator input on an instance's browser or terminal arms its idle stop again. */
  touch(agentId: string, instanceId: string): void {
    if (this.idle.has(instanceId)) {
      this.armIdle(agentId, instanceId);
    }
  }

  /**
   * The containers of this install, and the machines whose host was not read. One that names no
   * install is this one's when its machine is.
   */
  private async listOwn(): Promise<ContainerListing> {
    const { containers, unreadMachines } = await this.sandboxes.listContainers();
    const machines = new Set(await this.db.listMachineIds());
    return {
      containers: containers.filter((container) => container.installId !== null || machines.has(container.machineId)),
      unreadMachines,
    };
  }

  /**
   * Settles every container of this install and every row against each other: a container that
   * serves a whole machine is removed, and an instance whose container and row differ is settled.
   * A row whose machine's host was not read stays as it is. Every running instance no generation
   * has then counts down to its idle stop. Throws when the containers cannot be listed, or one
   * that serves a whole machine cannot be removed: it mounts the homes.
   */
  async reconcile(): Promise<void> {
    const rows = await this.db.listRuntimes();
    const { containers } = await this.listOwn();
    for (const container of containers.filter((item) => item.instanceId === null)) {
      await this.sandboxes.removeContainer(container);
    }
    const recorded = new Map<string, RuntimeRow>(rows.map((row) => [row.instance_id, row]));
    const named = containers.flatMap((container) => container.instanceId ?? []);
    for (const instanceId of new Set([...recorded.keys(), ...named])) {
      const row = recorded.get(instanceId);
      const held = containers.filter((container) => container.instanceId === instanceId);
      if (row?.state !== "running" || !isRecorded(row, held)) {
        logOperationFailure(await this.settle(instanceId));
      }
    }
    await this.armRunning();
  }

  /** Settles one instance on a fresh read of its row and its containers; returns the failure that stopped it. */
  private async settle(instanceId: string): Promise<OperationFailure | null> {
    try {
      await this.locks.run(instanceId, () => this.settleLocked(instanceId));
      return null;
    } catch (error) {
      return { message: "instance settle failed", fields: { instance_id: instanceId, operation: "instance.settle" }, error };
    }
  }

  /**
   * Leaves the instance with the one running container its row records, or stopped, with neither
   * a container nor a row. One whose machine's host was not read is left as it is.
   */
  private async settleLocked(instanceId: string): Promise<void> {
    const row = isInstanceId(instanceId) ? await this.db.getRuntime(instanceId) : null;
    const { containers, unreadMachines } = await this.listOwn();
    if (row !== null && unreadMachines.includes(row.machine_id)) {
      return;
    }
    const held = containers.filter((container) => container.instanceId === instanceId);
    if (row !== null && isRecorded(row, held)) {
      await this.db.saveRuntime({ ...row, state: "running" });
      return;
    }
    for (const container of held) {
      await this.sandboxes.removeContainer(container);
    }
    if (row !== null) {
      await this.sandboxes.destroy({ instanceId: row.instance_id, machineId: row.machine_id });
      await this.db.deleteRuntime(row.instance_id);
    }
    writeLog("info", "instance settled as stopped", { instance_id: instanceId, operation: "instance.settle" });
  }

  /** Cancels every idle stop, as the loop closes. */
  cancelTimers(): void {
    for (const instanceId of this.idle.keys()) {
      this.idle.cancel(instanceId);
    }
  }

  private async armRunning(): Promise<void> {
    for (const row of await this.db.listRuntimes()) {
      const waits = row.state === "running" && !this.generations.isInstanceClaimed(row.instance_id);
      if (waits && !this.idle.has(row.instance_id)) {
        this.armIdle(row.agent_id, row.instance_id);
      }
    }
  }
}

/** Reconciles the containers; returns the failure that stopped it. */
async function reconcileOnce(runtimes: Pick<InstanceRuntimes, "reconcile">): Promise<OperationFailure | null> {
  try {
    await runtimes.reconcile();
    return null;
  } catch (error) {
    return { message: "instance reconciliation failed", fields: { operation: "instance.reconcile" }, error };
  }
}

/** Reconciles the containers again and again, until the returned function stops it and the pass under way ends. */
export function startReconciling(
  runtimes: Pick<InstanceRuntimes, "reconcile">,
  intervalMs: number = RECONCILE_INTERVAL_MS,
): () => Promise<void> {
  let stopped = false;
  let running = Promise.resolve();
  const pass = async (): Promise<void> => {
    logOperationFailure(await reconcileOnce(runtimes));
    schedule();
  };
  let timer: NodeJS.Timeout;
  const schedule = (): void => {
    if (!stopped) timer = setTimeout(() => { running = pass(); }, intervalMs).unref();
  };
  schedule();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
