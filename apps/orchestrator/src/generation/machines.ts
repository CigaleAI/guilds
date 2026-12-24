import { asAgentId, asInstanceId, type InstanceId } from "../lib/instance-ids.js";
import type { CleanupTarget } from "../db/machine-cleanup.js";
import type { WorkspaceDir } from "../lib/agent-file.js";
import { MountedWorkspace, sameWorker, type WorkerCleanup, type WorkerIdentity, type MachineWorkspace } from "../sandbox/workspace.js";
import path from "node:path";
import { AgentValidationError, validateAgentConfig } from "../agents/validation.js";
import { getAgent, type AgentRow } from "../db/agents.js";
import { setMachineHarnesses } from "../db/machines.js";
import { finishAgentMove, listAgentMoves, listInstances, type AgentMove } from "../db/instances.js";
import type { AgentMoveWorker } from "../db/schema/index.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import type { AgentConfig } from "../db/schema/index.js";
import { moveAgent, type AgentMoveLimits } from "../machines/placement.js";
import { errorMessage, errorName, writeLog } from "../observability/log.js";
import {
  BROWSER_PROFILE,
  machineSpec,
  type AgentSeat,
  type MachineSpec,
} from "../sandbox/index.js";
import { SandboxError, type SandboxHandle } from "../sandbox/sdk.js";
import type { ActiveGenerations } from "./active-generations.js";
import {
  AgentGoneError,
  logOperationFailure,
  RunRequestError,
  SandboxStoppedError,
  type OperationFailure,
} from "./errors.js";
import { IdleTimers } from "./idle.js";

/**
 * The machines agents run on: one container per machine, every agent's commands in its own home
 * there, and each agent's browser and terminal on the ports of its slot.
 */
export type GenerationSandboxes = {
  /** Remote workers own their filesystem. A missing workspace is a refusal. */
  workspace?(machineId: string): Promise<MachineWorkspace>;
  cleanup?: WorkerCleanup;
  /** The machine's running container, created when there is none or replaced when its size changed. */
  ensure(machine: MachineSpec): Promise<SandboxHandle>;
  connectRunning(machineId: string): Promise<SandboxHandle | null>;
  /** The harness CLIs the machine's container carries, read when the provider created it. */
  harnessesOf?(machineId: string): string[] | null;
  destroy(machineId: string): Promise<void>;
  listRunningMachineIds(): Promise<Iterable<string>>;
  /**
   * Starts the agent's display, Chrome, noVNC, and DevTools relay when they are not up, and waits
   * until they answer.
   */
  startBrowser(sandbox: SandboxHandle, seat: AgentSeat): Promise<void>;
  stopBrowser(sandbox: SandboxHandle, seat: AgentSeat): Promise<void>;
  /** Stops the agent's browser and terminal and removes its runtime files. */
  purgeAgent(sandbox: SandboxHandle, seat: AgentSeat): Promise<void>;
  novncTarget(sandbox: SandboxHandle, seat: AgentSeat): Promise<[string, Record<string, string>]>;
  /** The upstream base and headers of the agent's DevTools relay, which forwards to its Chrome. */
  cdpTarget(sandbox: SandboxHandle, seat: AgentSeat): Promise<[string, Record<string, string>]>;
  startCli(sandbox: SandboxHandle, seat: AgentSeat): Promise<string>;
  cliTarget(sandbox: SandboxHandle, seat: AgentSeat, token: string): Promise<[string, Record<string, string>]>;
  /** The host a machine runs on, and its workspace root there; core runs every machine on one. */
  machineHost?(machineId: string): Promise<{
    hostId: string;
    workspaceRoot: string;
    proxyUrl: string;
  } | null>;
};

/** The machine an agent row sits on, as its container runs it. */
export function agentMachine(agent: AgentRow): MachineSpec {
  return machineSpec({
    id: agent.machine_id,
    org_id: agent.org_id,
    box: agent.machine_box,
    // A numeric column reads as text.
    cpu: agent.machine_cpu === null ? null : Number(agent.machine_cpu),
    memory_mib: agent.machine_memory_mib,
  });
}

/** One instance's place on its agent's machine. */
export type InstanceSeat = Pick<AgentSeat, "instanceId" | "slot">;

/** An agent row's seat on its machine. */
export function agentSeat(agent: AgentRow): AgentSeat {
  return {
    agentId: asAgentId(agent.id),
    instanceId: agent.instance_id,
    machineId: agent.machine_id,
    slot: agent.machine_slot,
    browserLanguage: agent.config.browser_language,
  };
}

/** The worker a move's homes are on, as its `agent_moves` row records it. */
export function moveWorker(identity: WorkerIdentity): AgentMoveWorker {
  return { provider: identity.hostId, id: `${identity.generation}/${identity.volume}` };
}

/** The db/ functions the machines read agents and keep their state through. */
export type AgentMachinesDatabase = {
  getAgent: BoundQuery<typeof getAgent>;
  setMachineHarnesses: BoundQuery<typeof setMachineHarnesses>;
  moveAgent: BoundQuery<typeof moveAgent>;
  listInstances: BoundQuery<typeof listInstances>;
  listAgentMoves: BoundQuery<typeof listAgentMoves>;
  finishAgentMove: BoundQuery<typeof finishAgentMove>;
};

/** The db/ functions the machines read agents and keep their state through, on `db`. */
export function agentMachinesDatabase(db: Queryable): AgentMachinesDatabase {
  return {
    getAgent: bindQuery(db, getAgent),
    setMachineHarnesses: bindQuery(db, setMachineHarnesses),
    moveAgent: bindQuery(db, moveAgent),
    listInstances: bindQuery(db, listInstances),
    listAgentMoves: bindQuery(db, listAgentMoves),
    finishAgentMove: bindQuery(db, finishAgentMove),
  };
}

/** What the machines are run with, built once by the loop. */
export type AgentMachinesServices = {
  db: AgentMachinesDatabase;
  sandboxes: GenerationSandboxes;
  /** Where machine directories are kept when the provider names no host for a machine. */
  workspaceRoot: string;
  generations: ActiveGenerations;
};

/**
 * The machines the agents of one loop run on: each machine's container, woken for work and
 * stopped after an idle timeout, and each agent's Chrome and terminal on it.
 */
export class AgentMachines {
  readonly db: AgentMachinesDatabase;
  readonly sandboxes: GenerationSandboxes;
  readonly workspaceRoot: string;
  private readonly generations: ActiveGenerations;
  /** Each running machine's idle stop, by machine id. */
  readonly idle: IdleTimers;
  /** Each running Chrome's idle stop, by instance id (a primary's is its agent's id). */
  readonly browserIdle: IdleTimers;
  /** The agent of each instance whose Chrome idle stop is armed. */
  private readonly browserAgents = new Map<string, string>();
  /** The machine of each agent whose Browser or CLI view started or had input, until it moves or goes. */
  private readonly touched = new Map<string, string>();
  /** Operators' open terminal and browser connections, by instance, closed when it goes. */
  private readonly connections = new Map<string, Set<() => void>>();
  /** Machines whose tier or size changed while an agent on them generated. */
  readonly stale = new Set<string>();
  /** The harness list each machine's row was last given. */
  private readonly harnessReports = new Map<string, string>();

  constructor(services: AgentMachinesServices, idleTimeoutMs: number) {
    this.db = services.db;
    this.sandboxes = services.sandboxes;
    this.workspaceRoot = services.workspaceRoot;
    this.generations = services.generations;
    this.idle = new IdleTimers(idleTimeoutMs);
    this.browserIdle = new IdleTimers(idleTimeoutMs);
  }

  /** Cancels every idle stop, as the loop closes. */
  cancelTimers(): void {
    for (const machineId of this.idle.keys()) {
      this.cancelIdle(machineId);
    }
    for (const instanceId of this.browserIdle.keys()) {
      this.cancelBrowserIdle(instanceId);
    }
  }

  /** Arms the idle stop of every running machine no agent generates on, as the loop starts. */
  async armIdleForRunning(): Promise<void> {
    for (const machineId of await this.sandboxes.listRunningMachineIds()) {
      if (!this.generations.isMachineBusy(machineId)) {
        this.armIdle(machineId);
      }
    }
  }

  /**
   * A machine no agent generates on any more: it goes when it changed meanwhile, and otherwise
   * counts down to its idle stop.
   */
  releaseMachine(machineId: string): void {
    if (this.stale.has(machineId)) {
      void this.machineChanged(machineId);
    } else {
      this.armIdle(machineId);
    }
  }

  /**
   * The container a generation of the agent runs in: the machine's running one while another
   * agent there generates, even when the machine was resized, and otherwise one ensured at the
   * machine's current size.
   */
  async sandboxForGeneration(agent: AgentRow): Promise<SandboxHandle> {
    const machine = agentMachine(agent);
    const shared = this.generations.isMachineBusy(machine.id, agent.instance_id)
      ? await this.sandboxes.connectRunning(machine.id)
      : null;
    let sandbox = shared;
    if (sandbox === null) {
      sandbox = await this.sandboxes.ensure(machine);
      this.stale.delete(machine.id);
    }
    this.reportHarnesses(machine.id);
    return sandbox;
  }

  /** Keeps the agent's Chrome up for a browser call: its idle stop restarts, or it starts. */
  async ensureRunBrowser(agent: AgentRow, sandbox: SandboxHandle): Promise<void> {
    if (this.browserIdle.has(agent.instance_id)) {
      this.armBrowserIdle(agent.instance_id, agent.id);
      return;
    }
    await this.startAgentBrowser(agent, sandbox);
  }

  cancelIdle(machineId: string): void {
    this.idle.cancel(machineId);
  }

  /** Arms a machine's idle stop: its container goes after the idle timeout without work or input. */
  armIdle(machineId: string): void {
    this.idle.arm(machineId, async () =>
      this.generations.isMachineBusy(machineId) ? null : this.destroyContainer(machineId, "sandbox.idle.stop"),
    );
  }

  /**
   * Destroys the machine's container, which then no longer runs at a stale size; returns the
   * failure of a destroy that did not go through, logged as `operation`.
   */
  private async destroyContainer(machineId: string, operation: string): Promise<OperationFailure | null> {
    try {
      await this.sandboxes.destroy(machineId);
    } catch (error) {
      return { message: "sandbox destroy failed", fields: { machine_id: machineId, operation }, error };
    }
    this.stale.delete(machineId);
    return null;
  }

  /** Cancels the Chrome idle stop of one instance; a primary's instance id is its agent's id. */
  cancelBrowserIdle(instanceId: string): void {
    this.browserIdle.cancel(instanceId);
    this.browserAgents.delete(instanceId);
  }

  /** Cancels the Chrome idle stop of every instance of the agent. */
  private cancelAgentBrowserIdles(agentId: string): void {
    for (const instanceId of this.agentBrowserInstances(agentId)) {
      this.cancelBrowserIdle(instanceId);
    }
  }

  /** The agent's primary and every instance of it whose Chrome idle stop is armed. */
  private agentBrowserInstances(agentId: string): string[] {
    const armed = [...this.browserAgents].filter(([, owner]) => owner === agentId).map(([instanceId]) => instanceId);
    return [...new Set([agentId, ...armed])];
  }

  /**
   * Arms an instance's Chrome idle stop: it stops after the idle timeout without a browser call
   * or input. Each instance has its own timer and its own Chrome.
   */
  armBrowserIdle(instanceId: string, agentId: string = instanceId): void {
    this.browserAgents.set(instanceId, agentId);
    this.browserIdle.arm(instanceId, () => this.stopAgentBrowser(agentId, instanceId));
  }

  /**
   * Stops the Chrome of one instance of the agent, its primary by default, when its machine
   * runs. Its profile and logins stay in its home. Returns the failure of a stop that did not
   * go through.
   */
  async stopAgentBrowser(agentId: string, instanceId: string = agentId): Promise<OperationFailure | null> {
    this.cancelBrowserIdle(instanceId);
    const agent = await this.db.getAgent(agentId, asInstanceId(instanceId));
    if (agent === null) {
      return null;
    }
    try {
      const sandbox = await this.sandboxes.connectRunning(agent.machine_id);
      if (sandbox !== null) {
        await this.sandboxes.stopBrowser(sandbox, agentSeat(agent));
      }
      return null;
    } catch (error) {
      return {
        message: "browser stop failed",
        fields: { agent_id: agentId, instance_id: instanceId, operation: "browser.stop" },
        error,
      };
    }
  }

  /**
   * A machine's tier or size changed: an idle container goes now, a busy one once the last
   * generation on it ends. The next work on the machine starts a container of the new size. A
   * container that fails to go is logged and replaced when the machine is next ensured.
   */
  async machineChanged(machineId: string): Promise<void> {
    this.stale.add(machineId);
    if (this.generations.isMachineBusy(machineId)) {
      return;
    }
    this.cancelIdle(machineId);
    logOperationFailure(await this.destroyContainer(machineId, "sandbox.refresh"));
  }

  /** Capture the worker before a machine or its placement disappears. */
  async cleanupTarget(db: Queryable, orgId: string, machineId: string): Promise<CleanupTarget> {
    const { cleanup, workspace, machineHost } = this.sandboxes;
    if (!cleanup && (workspace || machineHost)) throw new SandboxError("worker cleanup is unavailable");
    const identity = cleanup
      ? await cleanup.capture(db, orgId, machineId)
      : new MountedWorkspace(this.workspaceRoot, machineId).identity;
    if (!identity.hostId || !identity.generation || !identity.volume) throw new SandboxError("incomplete cleanup identity");
    return { ...identity, machineId, orgId };
  }

  /** Never resolve a deleted machine by its former organisation's current placement. */
  async deleteMachine(target: CleanupTarget): Promise<void> {
    const { machineId } = target;
    this.cancelIdle(machineId);
    this.stale.delete(machineId);
    if (this.sandboxes.cleanup) return this.sandboxes.cleanup.destroy(target);
    const workspace = new MountedWorkspace(this.workspaceRoot, machineId);
    if (this.sandboxes.workspace || this.sandboxes.machineHost || !sameWorker(workspace.identity, target)) {
      throw new SandboxError("cleanup target changed");
    }
    await this.sandboxes.destroy(machineId);
    await workspace.removeMachine();
  }

  /**
   * The agent's browser settings changed: its Chrome stops, and the next browser call or Browser
   * tab starts it again with them. Other agents on the machine keep theirs.
   */
  async agentBrowserChanged(agentId: string): Promise<void> {
    for (const instanceId of this.agentBrowserInstances(agentId)) {
      logOperationFailure(await this.stopAgentBrowser(agentId, instanceId));
    }
  }

  /**
   * The Chrome of one instance of the agent, its primary by default, for the Browser tab: its
   * machine woken, its display and noVNC up. A named instance must be the agent's and `ready`.
   */
  async ensureBrowser(agentId: string, instanceId?: string): Promise<unknown> {
    // A browser start takes the agent's lifecycle lock shared, so it never starts on a profile
    // that an add, a removal, a login copy, or a move replaces. The seat is read under the lock
    // too: one read before it could name an instance removed, or a slot moved, while it waited.
    return this.generations.withLifecycle(agentId, "shared", async () => {
      const agent = await this.generations.runnableAgent(agentId, instanceId);
      if (!this.validConfig(agent).browser) {
        throw new RunRequestError(409, "browser is not enabled");
      }
      const sandbox = await this.wakeAgent(agent);
      this.touched.set(agentId, agent.machine_id);
      await this.startAgentBrowser(agent, sandbox);
      return sandbox;
    });
  }

  /** Starts the agent's Chrome on its machine and arms its idle stop. */
  async startAgentBrowser(agent: AgentRow, sandbox: SandboxHandle): Promise<void> {
    try {
      await this.sandboxes.startBrowser(sandbox, agentSeat(agent));
    } catch (error) {
      if (error instanceof SandboxError) {
        throw new RunRequestError(503, error.message);
      }
      throw error;
    }
    this.armBrowserIdle(agent.instance_id, agent.id);
  }

  /** The noVNC target of the instance's Chrome, its seat and container read under the shared lifecycle lock. */
  async browserProxyTarget(agentId: string, instanceId?: string): Promise<ProxyTarget> {
    return this.generations.withLifecycle(agentId, "shared", async () => {
      const agent = await this.generations.runnableAgent(agentId, instanceId);
      const sandbox = await this.sandboxes.connectRunning(agent.machine_id);
      if (sandbox === null) {
        throw new RunRequestError(503, "sandbox is not running");
      }
      try {
        return proxyTarget(sandbox, await this.sandboxes.novncTarget(sandbox, agentSeat(agent)));
      } catch {
        throw new RunRequestError(503, "browser view is unavailable");
      }
    });
  }

  /** Wakes the agent's machine and starts the terminal of one instance, its primary by default, in its home. */
  async ensureCli(agentId: string, instanceId?: string): Promise<unknown> {
    // A CLI start takes the agent's lifecycle lock shared, like a browser start: never in a home
    // that an add, a removal, a login copy, or a move replaces, and never on a seat read before it.
    return this.generations.withLifecycle(agentId, "shared", async () => {
      const agent = await this.generations.runnableAgent(agentId, instanceId);
      const sandbox = await this.wakeAgent(agent);
      this.touched.set(agentId, agent.machine_id);
      await this.startCliOn(sandbox, agent);
      return sandbox;
    });
  }

  /** The agent's config, refused with 422 when it does not validate. */
  private validConfig(agent: AgentRow): AgentConfig {
    try {
      return validateAgentConfig(agent.config);
    } catch (error) {
      if (error instanceof AgentValidationError) {
        throw new RunRequestError(422, error.message);
      }
      throw error;
    }
  }

  /**
   * The agent's machine, running: the container as is while an agent on it generates, otherwise
   * ensured, with the agent's home ready and the machine's idle timer armed.
   */
  async wakeSandbox(agentId: string, instanceId?: string): Promise<SandboxHandle> {
    return this.wakeAgent(await this.generations.runnableAgent(agentId, instanceId));
  }

  /** The machine of this seat of the agent, running, with the seat's home ready. */
  private async wakeAgent(agent: AgentRow): Promise<SandboxHandle> {
    const config = this.validConfig(agent);
    const machine = agentMachine(agent);
    try {
      await (await this.workspace(machine.id)).prepare(agent.instance_id, config.browser);
    } catch (error) {
      throw new RunRequestError(503, errorMessage(error));
    }
    if (this.generations.isMachineBusy(machine.id)) {
      const sandbox = await this.sandboxes.connectRunning(machine.id);
      if (sandbox === null) {
        throw new RunRequestError(503, "sandbox is not running");
      }
      return sandbox;
    }
    let sandbox: SandboxHandle;
    try {
      sandbox = await this.sandboxes.ensure(machine);
    } catch (error) {
      if (error instanceof SandboxError) {
        throw new RunRequestError(503, error.message);
      }
      throw error;
    }
    this.stale.delete(machine.id);
    this.armIdle(machine.id);
    this.reportHarnesses(machine.id);
    return sandbox;
  }

  /**
   * Keeps on the machine's row the harness CLIs its container carries, as the provider read
   * them when it created the container.
   */
  reportHarnesses(machineId: string): void {
    const listed = this.sandboxes.harnessesOf?.(machineId) ?? null;
    if (listed === null || this.harnessReports.get(machineId) === listed.join(" ")) {
      return;
    }
    this.harnessReports.set(machineId, listed.join(" "));
    void Promise.resolve(this.db.setMachineHarnesses?.(machineId, listed)).catch((cause: unknown) => {
      writeLog("warn", errorMessage(cause), { operation: "machine.harnesses", error_type: errorName(cause) });
    });
  }

  /**
   * The terminal target of one instance: its seat, its running container, the CLI start and the
   * target all under the shared lifecycle lock, so a removal or a move that finishes while this
   * waits is never answered with the deleted seat or the slot it left.
   */
  async cliProxyTarget(agentId: string, instanceId?: string): Promise<ProxyTarget> {
    return this.generations.withLifecycle(agentId, "shared", async () => {
      const agent = await this.generations.runnableAgent(agentId, instanceId);
      const sandbox = await this.sandboxes.connectRunning(agent.machine_id);
      if (sandbox === null) {
        throw new SandboxStoppedError();
      }
      const token = await this.startCliOn(sandbox, agent);
      try {
        return proxyTarget(sandbox, await this.sandboxes.cliTarget(sandbox, agentSeat(agent), token));
      } catch {
        throw new RunRequestError(503, "terminal is unavailable");
      }
    });
  }

  private async startCliOn(sandbox: SandboxHandle, agent: AgentRow): Promise<string> {
    try {
      return await this.sandboxes.startCli(sandbox, agentSeat(agent));
    } catch (error) {
      if (error instanceof SandboxError) {
        throw new RunRequestError(503, error.message);
      }
      throw error;
    }
  }

  /**
   * Operator input on a proxied Browser or CLI view counts as activity: the armed idle timers of
   * the agent's machine and of its Chrome restart.
   */
  touchSandbox(agentId: string, instanceId: string = agentId): void {
    if (this.browserIdle.has(instanceId)) {
      this.armBrowserIdle(instanceId, agentId);
    }
    const known = this.touched.get(agentId);
    if (known !== undefined) {
      this.touchMachine(known);
      return;
    }
    void this.db.getAgent(agentId).then(
      (agent) => {
        if (agent !== null) {
          this.touched.set(agentId, agent.machine_id);
          this.touchMachine(agent.machine_id);
        }
      },
      () => undefined,
    );
  }

  /** Input on a running machine's views arms its idle stop again. */
  private touchMachine(machineId: string): void {
    if (!this.generations.isMachineBusy(machineId) && this.idle.has(machineId)) {
      this.armIdle(machineId);
    }
  }

  /** A seat for each instance of the agent, in any state, on the agent's machine. */
  private async agentSeats(agent: AgentRow): Promise<AgentSeat[]> {
    const seat = agentSeat(agent);
    const instances = await this.db.listInstances(agent.id);
    if (instances.length === 0) {
      return [seat];
    }
    return instances.map((instance) => ({ ...seat, instanceId: instance.id, slot: instance.machine_slot }));
  }

  /**
   * Stops the processes of every instance of the agent on its machine when it runs, and removes
   * their runtime files and their homes. The machine's container stays up for the other agents on
   * it. Returns the failure of a stop that did not go through, with every home kept.
   */
  async removeAgent(agent: AgentRow): Promise<OperationFailure | null> {
    const failure = await this.stopAgent(agent);
    if (failure !== null) {
      return failure;
    }
    await this.removeAgentHomes(agent);
    return null;
  }

  /**
   * Stops the processes of every instance of the agent on its machine when it runs and removes
   * their runtime files; every home stays. Returns the failure of a stop that did not go through.
   */
  async stopAgent(agent: AgentRow): Promise<OperationFailure | null> {
    this.cancelAgentBrowserIdles(agent.id);
    this.touched.delete(agent.id);
    return this.purgeAgentProcesses(agent, await this.agentSeats(agent));
  }

  /** Removes the home of every instance of an agent whose processes stopped, closing its connections. */
  async removeAgentHomes(agent: AgentRow): Promise<void> {
    const workspace = await this.workspace(agent.machine_id);
    for (const seat of await this.agentSeats(agent)) {
      this.cancelBrowserIdle(seat.instanceId);
      this.closeConnections(seat.instanceId);
      await workspace.remove(seat.instanceId);
    }
  }

  /**
   * Keeps `close` for an operator's open connection to one instance's terminal or browser, until
   * the returned function forgets it. The instance's removal, or its agent's, calls it.
   */
  trackConnection(instanceId: string, close: () => void): () => void {
    let open = this.connections.get(instanceId);
    if (!open) {
      open = new Set();
      this.connections.set(instanceId, open);
    }
    open.add(close);
    return () => {
      open.delete(close);
      if (open.size === 0 && this.connections.get(instanceId) === open) this.connections.delete(instanceId);
    };
  }

  /** Closes every open terminal and browser connection to one instance. */
  private closeConnections(instanceId: string): void {
    const open = this.connections.get(instanceId);
    this.connections.delete(instanceId);
    for (const close of open ?? []) close();
  }

  /** Makes an added instance's home on the agent's machine, empty, as a new agent's is. */
  async prepareInstanceHome(agent: AgentRow, instanceId: InstanceId): Promise<void> {
    await (await this.workspace(agent.machine_id)).prepare(instanceId, agent.config.browser === true);
  }

  /**
   * Replaces the destination instance's browser profile with a copy of the source's, both
   * browsers stopped first. Refused before anything changes on a provider that cannot copy
   * between homes; a failed copy leaves the destination's profile as it was.
   */
  async copyBrowserProfile(agent: AgentRow, source: InstanceSeat, destination: InstanceSeat): Promise<void> {
    const workspace = await this.workspace(agent.machine_id);
    if (!workspace.copyBetween) {
      throw new RunRequestError(409, "this machine's provider cannot copy logins between instances");
    }
    const sandbox = await this.sandboxes.connectRunning(agent.machine_id);
    for (const seat of [source, destination]) {
      this.cancelBrowserIdle(seat.instanceId);
      if (sandbox !== null) {
        await this.sandboxes.stopBrowser(sandbox, { ...agentSeat(agent), ...seat });
      }
    }
    await workspace.copyBetween(source.instanceId, destination.instanceId, [BROWSER_PROFILE]);
  }

  /**
   * Stops one instance's Chrome, CLI, and harness processes on the agent's machine when it runs,
   * then removes its runtime files and its home. Returns the failure of a stop that did not go
   * through, with the home kept.
   */
  async removeInstanceHome(agent: AgentRow, instanceId: InstanceId, slot: number): Promise<OperationFailure | null> {
    this.cancelBrowserIdle(instanceId);
    this.closeConnections(instanceId);
    const failure = await this.purgeAgentProcesses(agent, [{ ...agentSeat(agent), instanceId, slot }]);
    if (failure !== null) {
      return failure;
    }
    await (await this.workspace(agent.machine_id)).remove(instanceId);
    return null;
  }

  /**
   * Stops the processes of each seat and removes its runtime files on the agent's machine when it
   * runs; returns the first failure of a stop that did not go through. Every seat is tried.
   */
  private async purgeAgentProcesses(agent: AgentRow, seats: readonly AgentSeat[]): Promise<OperationFailure | null> {
    const sandbox = await this.sandboxes.connectRunning(agent.machine_id);
    if (sandbox === null) {
      return null;
    }
    let failure: OperationFailure | null = null;
    for (const seat of seats) {
      const stopped = await this.purgeSeat(sandbox, agent, seat);
      failure ??= stopped;
    }
    return failure;
  }

  /** Stops one seat's processes; returns the failure of a stop that did not go through. */
  private async purgeSeat(sandbox: SandboxHandle, agent: AgentRow, seat: AgentSeat): Promise<OperationFailure | null> {
    try {
      await this.sandboxes.purgeAgent(sandbox, seat);
      return null;
    } catch (error) {
      return {
        message: "agent stop failed",
        fields: { agent_id: agent.id, instance_id: seat.instanceId, machine_id: agent.machine_id, operation: "agent.stop" },
        error,
      };
    }
  }

  /**
   * Moves an agent, every instance with it, to another machine of its organisation. Both machines
   * must keep their directories under one workspace root. Every instance's processes stop on the
   * machine it leaves; the database moves first, so the target's slots are held by the instances'
   * own rows and the move is recorded; then each home moves; then the move ends. A move cut off
   * after the database moved is resumed: by the next move of the agent, or at boot.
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
    const seats = await this.agentSeats(agent);
    const { source } = await this.assertMovable(agentId, from, machineId, seats);
    this.generations.holdAgent(agentId);
    this.touched.delete(agentId);
    try {
      this.cancelAgentBrowserIdles(agentId);
      const sandbox = await this.sandboxes.connectRunning(from);
      if (sandbox !== null) {
        for (const seat of seats) {
          this.cancelBrowserIdle(seat.instanceId);
          await this.sandboxes.purgeAgent(sandbox, seat);
        }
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
    const source = await this.workspace(move.fromMachineId);
    const target = await this.workspace(move.toMachineId);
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

  /** A provider with its own storage never falls back to this process's filesystem. */
  async workspace(machineId: string): Promise<MachineWorkspace> {
    if (this.sandboxes.workspace) return this.sandboxes.workspace(machineId);
    if (!this.sandboxes.machineHost) return new MountedWorkspace(this.workspaceRoot, machineId);
    const host = await this.sandboxes.machineHost(machineId);
    if (!host?.hostId || !host.workspaceRoot) throw new RunRequestError(409, "machine host is unavailable");
    return new MountedWorkspace(host.workspaceRoot, machineId, {
      hostId: host.hostId, generation: "mounted", volume: path.resolve(host.workspaceRoot),
    });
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
    const source = await this.workspace(from);
    const target = await this.workspace(to);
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

  /**
   * The home of the instance `agent` was loaded as, on the host: its folder in its machine's
   * directory; refused for an agent that is gone.
   */
  async agentWorkspace(agent: AgentRow | null): Promise<WorkspaceDir> {
    if (agent === null) throw new AgentGoneError();
    return (await this.workspace(agent.machine_id)).files(agent.instance_id);
  }
}

/** Instance states a move must wait out: an add or a removal under way. */
const UNSETTLED_STATES: ReadonlySet<string> = new Set(["provisioning", "removing"]);

type ProxyTarget = [string, Record<string, string>, (() => Promise<boolean>)?];

function proxyTarget(sandbox: SandboxHandle, target: [string, Record<string, string>]): ProxyTarget {
  return sandbox.control ? [...target, sandbox.control.current] : target;
}
