/**
 * The containers instances run in, one each: started for work, stopped once idle, and settled
 * against what the sandbox provider lists. The database keeps a row per container from before it is
 * created until it is confirmed gone, so a process that stops in between leaves a row the next one
 * settles. Whatever starts, stops, or settles one instance runs alone, in the order it came.
 */
import { getAgent, type AgentRow } from "../db/agents.js";
import { listMachineIds } from "../db/machines.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import { deleteRuntime, getRuntime, listRuntimes, saveRuntime, type RecordedRuntime, type RuntimeRow } from "../db/runtimes.js";
import { newId } from "../lib/ids.js";
import { asAgentId, isInstanceId, type InstanceId } from "../lib/instance-ids.js";
import { KeyedLock } from "../lib/lock.js";
import { within } from "../lib/within.js";
import { agentNeedsOf, instanceCeiling } from "../machines/index.js";
import { writeLog } from "../observability/log.js";
import { machineSpec, type MachineSpec, type RuntimeContainer, type RuntimeSpec } from "../sandbox/runtime.js";
import type { SandboxHandle } from "../sandbox/sdk.js";
import type { ActiveGenerations } from "./active-generations.js";
import { logOperationFailure, type OperationFailure } from "./errors.js";
import { IdleTimers } from "./idle.js";
import type { HomeSizes } from "./home-sizes.js";
import type { GenerationSandboxes } from "./machines.js";

/** How long after one reconciliation the next runs. */
const RECONCILE_INTERVAL_MS = 60_000;

/** How long a stop, or the end of a session, waits for a home's size, its container's answer included. */
const MEASURE_MS = 30_000;

/** The db/ functions the instances' containers are recorded through. */
export type InstanceRuntimesDatabase = {
  getAgent: BoundQuery<typeof getAgent>;
  getRuntime: BoundQuery<typeof getRuntime>;
  listRuntimes: BoundQuery<typeof listRuntimes>;
  saveRuntime: BoundQuery<typeof saveRuntime>;
  deleteRuntime: BoundQuery<typeof deleteRuntime>;
  listMachineIds: BoundQuery<typeof listMachineIds>;
};

/** The db/ functions the instances' containers are recorded through, on `db`. */
export function instanceRuntimesDatabase(db: Queryable): InstanceRuntimesDatabase {
  return {
    getAgent: bindQuery(db, getAgent),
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
  sandboxes: Pick<GenerationSandboxes, "ensure" | "fits" | "connectRunning" | "destroy" | "listContainers" | "listInstanceContainers" | "removeContainer">;
  generations: Pick<ActiveGenerations, "isInstanceClaimed" | "withLifecycle">;
  homes: Pick<HomeSizes, "measure">;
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
    browserLanguage: agent.config.browser ? agent.config.browser_language : null,
  };
}

/** Whether the container is the one the row records, running, and no stop of it was cut off. */
function isRecorded(row: RuntimeRow, container: RuntimeContainer): boolean {
  return row.state !== "stopping" && container.running && container.creation === row.creation;
}

export class InstanceRuntimes {
  /** Each running instance's idle stop, by instance id. */
  readonly idle: IdleTimers;
  private readonly db: InstanceRuntimesDatabase;
  private readonly sandboxes: InstanceRuntimesServices["sandboxes"];
  private readonly generations: InstanceRuntimesServices["generations"];
  private readonly homes: InstanceRuntimesServices["homes"];
  private readonly locks = new KeyedLock();
  /** The machines whose host the last reconciliation could not read, or left a container that serves the whole machine on. */
  private unreadMachines = new Set<string>();

  constructor(
    services: InstanceRuntimesServices,
    idleTimeoutMs: number,
    private readonly measureMs: number = MEASURE_MS,
  ) {
    this.db = services.db;
    this.sandboxes = services.sandboxes;
    this.generations = services.generations;
    this.homes = services.homes;
    this.idle = new IdleTimers(idleTimeoutMs);
  }

  /**
   * The instance's container, running: the one it has when it still fits the instance, in the pool
   * of the machine its agent left too, else a new one in its machine's pool. A start that does not
   * go through leaves the container `unknown`, for the next start or reconciliation to settle.
   * The caller holds the agent's lifecycle lock, shared, and read `agent` under it.
   */
  async start(agent: AgentRow): Promise<SandboxHandle> {
    return this.locks.run(agent.instance_id, () => this.startLocked(agent));
  }

  private async startLocked(agent: AgentRow): Promise<SandboxHandle> {
    const spec = runtimeSpec(agent);
    const row = await this.db.getRuntime(agent.instance_id);
    const kept = row?.state === "running" && !(await this.isOutdated(row, spec)) ? await this.reconnect(row) : null;
    return kept ?? this.startNew(agent, spec, row);
  }

  /**
   * The running container `row` records, used again as it is, its row unchanged; null when it no
   * longer runs, or another took its place.
   */
  private async reconnect(row: RuntimeRow): Promise<SandboxHandle | null> {
    try {
      const running = await this.sandboxes.connectRunning({ instanceId: row.instance_id, machineId: row.machine_id });
      return running?.creation === row.creation ? running.sandbox : null;
    } catch (error) {
      await this.db.saveRuntime({ ...row, state: "unknown" });
      throw error;
    }
  }

  /**
   * Starts the instance under a creation no container had, recorded before the container is
   * created. The provider may still answer with a container that fits and that `row` does not
   * record as running: the row then takes that one's creation.
   */
  private async startNew(agent: AgentRow, spec: RuntimeSpec, row: RuntimeRow | null): Promise<SandboxHandle> {
    const recorded = await this.recordStart(agent, row);
    try {
      const { sandbox, creation, machineId } = await this.sandboxes.ensure(spec, recorded.creation);
      await this.db.saveRuntime({ ...recorded, machine_id: machineId, state: "running", creation });
      return sandbox;
    } catch (error) {
      await this.db.saveRuntime({ ...recorded, state: "unknown" });
      throw error;
    }
  }

  /**
   * Whether the running container `row` records is not used again: it was retired, or it is not the
   * one `spec` would create.
   */
  private async isOutdated(row: RuntimeRow, spec: RuntimeSpec): Promise<boolean> {
    return row.retired || !(await this.sandboxes.fits(spec));
  }

  /**
   * Records the start of a new container in place of `row`: `starting`, its `creation` new. A
   * retired container is removed first: nothing in the container itself says that it is.
   */
  private async recordStart(agent: AgentRow, row: RuntimeRow | null): Promise<RecordedRuntime> {
    if (row !== null && row.retired) {
      await this.sandboxes.destroy({ instanceId: row.instance_id, machineId: row.machine_id });
    }
    const starting = {
      instance_id: agent.instance_id, machine_id: agent.machine_id, state: "starting" as const, creation: newId("rt"),
    };
    await this.db.saveRuntime(starting);
    return starting;
  }

  /** The instance's container as it runs; null for a stopped instance. */
  async connect(agent: Pick<AgentRow, "instance_id">): Promise<SandboxHandle | null> {
    const row = await this.db.getRuntime(agent.instance_id);
    const running = row === null
      ? null
      : await this.sandboxes.connectRunning({ instanceId: row.instance_id, machineId: row.machine_id });
    return running?.sandbox ?? null;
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
      return row === null ? null : this.stopIdle(row);
    });
  }

  /** Stops the instance `row` records unless it is claimed, its lock held by the caller. */
  private async stopIdle(row: RuntimeRow): Promise<OperationFailure | null> {
    // Read last: a generation that claims the instance from here on starts its container after this stop.
    return this.generations.isInstanceClaimed(row.instance_id)
      ? null
      : this.stopLocked({ agentId: row.agent_id, instanceId: row.instance_id, machineId: row.machine_id }, row);
  }

  /**
   * Stores the size of a running instance's home: what was freed or taken in it then counts for
   * every agent whose home the machine stores. The caller holds the agent's lifecycle lock, or the
   * instance's own. Returns the failure of a measure that did not go through in time, which leaves
   * the size stored before and stands in the way of nothing.
   */
  async measureHome(instanceId: InstanceId): Promise<OperationFailure | null> {
    try {
      await within(this.measureRunning(instanceId), this.measureMs, "the measure of a home");
      return null;
    } catch (error) {
      return { message: "home measure failed", fields: { instance_id: instanceId, operation: "workspace.measure" }, error };
    }
  }

  private async measureRunning(instanceId: InstanceId): Promise<void> {
    const row = await this.db.getRuntime(instanceId);
    const agent = row === null ? null : await this.db.getAgent(row.agent_id, instanceId);
    const sandbox = agent === null ? null : await this.connect(agent);
    if (agent !== null && sandbox !== null) {
      await this.homes.measure("", agent, sandbox);
    }
  }

  private async stopLocked(seat: RuntimeSeat, row: RuntimeRow | null): Promise<OperationFailure | null> {
    const { agentId, instanceId } = seat;
    const machineId = row?.machine_id ?? seat.machineId;
    this.idle.cancel(instanceId);
    if (row !== null) {
      logOperationFailure(await this.measureHome(instanceId), "warn");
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
    return null;
  }

  /** Stops the idle instances of a machine, or of an agent, whose container a change no longer fits. */
  async replace(changed: RuntimeChange): Promise<void> {
    const rows = (await this.db.listRuntimes()).filter((row) =>
      "machineId" in changed ? row.machine_id === changed.machineId : row.agent_id === changed.agentId);
    for (const { instance_id: instanceId } of rows) {
      await this.replaceInstance(instanceId);
    }
  }

  /**
   * Stops the instance now when its container is not to be used again. One that is claimed stops
   * once its generation ends, on the same reading of its container and its row.
   */
  async replaceInstance(instanceId: InstanceId): Promise<void> {
    logOperationFailure(await this.stopOutdated(instanceId));
  }

  /**
   * Whether the last reconciliation could not read the machine's host, or could not remove a
   * container that serves the whole machine: what follows a reconciliation asks nothing of the host,
   * and neither removes nor replaces a home there.
   */
  isUnread(machineId: string): boolean {
    return this.unreadMachines.has(machineId);
  }

  /** The containers on record whose host the last reconciliation read. */
  async listReadRuntimes(): Promise<RuntimeRow[]> {
    return (await this.db.listRuntimes()).filter((row) => !this.isUnread(row.machine_id));
  }

  /** Stops every idle instance whose container no longer fits it, on the hosts the last reconciliation read. */
  async stopAllOutdated(): Promise<void> {
    for (const row of await this.listReadRuntimes()) {
      await this.replaceInstance(row.instance_id);
    }
  }

  /**
   * Stops the instance when its running container is not to be used again, unless it is claimed.
   * Returns the failure of a check or a stop that did not go through.
   */
  private async stopOutdated(instanceId: InstanceId): Promise<OperationFailure | null> {
    try {
      return await this.locks.run(instanceId, async () => {
        const row = await this.db.getRuntime(instanceId);
        const agent = row?.state === "running" ? await this.db.getAgent(row.agent_id, instanceId) : null;
        if (row === null || agent === null || !(await this.isOutdated(row, runtimeSpec(agent)))) {
          return null;
        }
        return this.stopIdle(row);
      });
    } catch (error) {
      return { message: "instance check failed", fields: { instance_id: instanceId, operation: "instance.check" }, error };
    }
  }

  /** An instance whose generation ended counts down to its idle stop, and stops at once when a change meanwhile no longer fits it. */
  release(agentId: string, instanceId: string): void {
    this.armIdle(agentId, instanceId);
    if (isInstanceId(instanceId)) {
      void this.replaceInstance(instanceId);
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
   * The containers of this install, on the hosts the provider reads now. One that names no install
   * is this one's when its machine is. Which machines were not read is kept for what follows.
   */
  private async listOwn(): Promise<RuntimeContainer[]> {
    const { containers, unreadMachines } = await this.sandboxes.listContainers();
    this.unreadMachines = new Set(unreadMachines);
    const machines = new Set(await this.db.listMachineIds());
    return containers.filter((container) => container.installId !== null || machines.has(container.machineId));
  }

  /**
   * Settles every container of this install and every row against each other. One listing says what
   * to look at: a container that serves a whole machine is removed, and an instance whose container
   * and row differ is settled. A row whose machine's host was not read stays as it is, for the pass
   * that reads it. Every running instance no generation has then counts down to its idle stop. Throws
   * when the containers cannot be listed, or one that serves a whole machine cannot be removed: it
   * mounts the homes.
   */
  async reconcile(): Promise<void> {
    const rows = await this.db.listRuntimes();
    const containers = await this.listOwn();
    for (const container of containers.filter((item) => item.instanceId === null)) {
      await this.removeMachineContainer(container);
    }
    const recorded = new Map<string, RuntimeRow>(rows.map((row) => [row.instance_id, row]));
    const named = containers.flatMap((container) => container.instanceId ?? []);
    for (const instanceId of new Set([...recorded.keys(), ...named])) {
      const row = recorded.get(instanceId) ?? null;
      const listed = containers.filter((container) => container.instanceId === instanceId);
      if (row === null || this.isUnsettled(row, listed)) {
        logOperationFailure(await this.settle(instanceId, listed));
      }
    }
    await this.armRunning();
  }

  /** Removes a container that serves a whole machine. One that stays leaves its machine as not read: it mounts the homes there. */
  private async removeMachineContainer(container: RuntimeContainer): Promise<void> {
    try {
      await this.sandboxes.removeContainer(container);
    } catch (error) {
      this.unreadMachines.add(container.machineId);
      throw error;
    }
  }

  /** Whether a row and the containers listed for its instance differ, its machine's host having been read. */
  private isUnsettled(row: RuntimeRow, listed: readonly RuntimeContainer[]): boolean {
    const isSettled = row.state === "running" && listed.length === 1 && listed.every((container) => isRecorded(row, container));
    return !this.isUnread(row.machine_id) && !isSettled;
  }

  /** Settles one instance the pass listed `listed` for; returns the failure that stopped it. */
  private async settle(instanceId: string, listed: readonly RuntimeContainer[]): Promise<OperationFailure | null> {
    try {
      await this.locks.run(instanceId, () => this.settleLocked(instanceId, listed));
      return null;
    } catch (error) {
      return { message: "instance settle failed", fields: { instance_id: instanceId, operation: "instance.settle" }, error };
    }
  }

  /**
   * Leaves the instance with the one running container its row records, or stopped, with neither
   * a container nor a row. When a container is replaced as it is removed, the instance is left to
   * the next pass.
   */
  private async settleLocked(instanceId: string, listed: readonly RuntimeContainer[]): Promise<void> {
    const row = isInstanceId(instanceId) ? await this.db.getRuntime(instanceId) : null;
    const held = row === null ? listed : await this.containersToSettle(row, listed);
    for (const container of held.filter((item) => row === null || !isRecorded(row, item))) {
      if ((await this.sandboxes.removeContainer(container)) === "replaced") {
        return;
      }
    }
    if (row !== null && held.some((container) => isRecorded(row, container))) {
      await this.db.saveRuntime({ ...row, state: "running" });
      return;
    }
    if (row === null && held.length === 0) {
      return;
    }
    if (row !== null) {
      await this.db.deleteRuntime(row.instance_id);
    }
    writeLog("info", "instance settled as stopped", { instance_id: instanceId, operation: "instance.settle" });
  }

  /**
   * The containers an instance with a row is settled on: those read again under its lock, since
   * the listing of the pass may be older than a start or a stop and may have missed one, and those
   * the pass listed that the row does not record, which a provider reads on the machine the row
   * names and so leaves out when they are in another machine's pool.
   */
  private async containersToSettle(row: RuntimeRow, listed: readonly RuntimeContainer[]): Promise<RuntimeContainer[]> {
    const read = await this.sandboxes.listInstanceContainers({ instanceId: row.instance_id, machineId: row.machine_id });
    const unread = listed.filter((item) =>
      !isRecorded(row, item)
      && !read.some((other) => other.sandboxId === item.sandboxId && other.creation === item.creation));
    return [...read, ...unread];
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

/** One pass over the instances' containers; returns the failure that stopped it. */
async function passOnce(inspect: () => Promise<void>): Promise<OperationFailure | null> {
  try {
    await inspect();
    return null;
  } catch (error) {
    return { message: "instance reconciliation failed", fields: { operation: "instance.reconcile" }, error };
  }
}

/** Runs `inspect` over the containers again and again, until the returned function stops it and the pass under way ends. */
export function startReconciling(
  inspect: () => Promise<void>,
  intervalMs: number = RECONCILE_INTERVAL_MS,
): () => Promise<void> {
  let stopped = false;
  let running = Promise.resolve();
  const pass = async (): Promise<void> => {
    logOperationFailure(await passOnce(inspect));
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
