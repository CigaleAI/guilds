import { asAgentId, isInstanceId } from "../lib/instance-ids.js";
import type { CleanupTarget } from "../db/machine-cleanup.js";
import type { WorkspaceDir } from "../lib/agent-file.js";
import { MountedWorkspace, sameWorker, type WorkerCleanup, type MachineWorkspace } from "../sandbox/workspace.js";
import path from "node:path";
import { AgentValidationError, validateAgentConfig } from "../agents/validation.js";
import { getAgent, type AgentRow } from "../db/agents.js";
import { listMachineInstances, setMachineHarnesses } from "../db/machines.js";
import { listInstances, type InstanceRow } from "../db/instances.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import type { AgentConfig } from "../db/schema/index.js";
import { assignMachine, type MachineAssignmentLimits } from "../machines/placement.js";
import { errorMessage, errorName, writeLog } from "../observability/log.js";
import { BROWSER_PROFILE, type AgentSeat } from "../sandbox/index.js";
import type { ContainerListing, ContainerRemoval, RuntimeContainer, RuntimeKey, RuntimeSpec, StartedRuntime } from "../sandbox/runtime.js";
import { SandboxError, type SandboxHandle } from "../sandbox/sdk.js";
import type { ActiveGenerations, InstanceRef } from "./active-generations.js";
import {
  AgentGoneError,
  logOperationFailure,
  RunRequestError,
  SandboxStoppedError,
  type OperationFailure,
} from "./errors.js";
import { InstanceCleanup } from "./instance-cleanup.js";
import { MachinePools, type PoolMachine } from "./machine-pools.js";
import type { InstanceRuntimes } from "./runtimes.js";

/**
 * The containers agents run in: one per running instance, in the pool of its machine, with its
 * home alone mounted and its browser and terminal inside.
 */
export type GenerationSandboxes = {
  /** Remote workers own their filesystem. A missing workspace is a refusal. */
  workspace?(machineId: string): Promise<MachineWorkspace>;
  cleanup?: WorkerCleanup;
  /**
   * The instance's running container, with the creation and the machine it is labelled with: the
   * one that holds the instance's identity when it fits `spec`, else a new one labelled
   * `creation`, made once the other is gone. No container had `creation` before the call, and a
   * call makes one container of it at most. Never a second container of the instance: it throws
   * when what holds the identity is unknown.
   */
  ensure(spec: RuntimeSpec, creation: string): Promise<StartedRuntime>;
  /**
   * Whether the instance's running container is the one `spec` would create: its size, its
   * browser, the image and the provider's own settings, and its pool's size unless it was left in
   * the pool of another machine. False when it has none.
   */
  fits(spec: RuntimeSpec): Promise<boolean>;
  /**
   * The instance's running container, with the creation and the machine it is labelled with; null
   * when it has none, its host gone for good included. The container connected to is the one of
   * that creation: one that took its place meanwhile is not answered with. A start uses the
   * container again through this call alone.
   */
  connectRunning(key: RuntimeKey): Promise<StartedRuntime | null>;
  /**
   * Removes the instance's container and returns once it is gone, which one on a host that is gone
   * for good already is. Throws when one stays, or when its host cannot be reached now.
   */
  destroy(key: RuntimeKey): Promise<void>;
  /**
   * This install's containers and those that name no install, in any state, and the machines whose
   * host could not be read. Another install's containers are never listed. One may be missing: that
   * a container is gone is read from `listInstanceContainers` alone.
   */
  listContainers(): Promise<ContainerListing>;
  /**
   * The instance's containers, in any state, as its host has them now; none when the host is gone
   * for good. Throws when the host cannot be reached now, or when one is another install's.
   */
  listInstanceContainers(key: RuntimeKey): Promise<RuntimeContainer[]>;
  /**
   * Removes one listed container and returns once it is no longer listed; throws when it stays. A
   * container that took its sandbox id since is another one: it stays, and `replaced` says so.
   */
  removeContainer(container: RuntimeContainer): Promise<ContainerRemoval>;
  /** The harness CLIs the machine's containers carry, read when the provider last created one. */
  harnessesOf?(machineId: string): string[] | null;
  /**
   * Starts the agent's display, Chrome, noVNC, and DevTools relay when they are not up, and waits
   * until they answer.
   */
  startBrowser(sandbox: SandboxHandle, seat: AgentSeat): Promise<void>;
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

/** The seat of the instance `agent` was loaded as. */
export function agentSeat(agent: AgentRow): AgentSeat {
  return {
    agentId: asAgentId(agent.id),
    instanceId: agent.instance_id,
    machineId: agent.machine_id,
    browserLanguage: agent.config.browser_language,
  };
}

/** An instance, as the agent's row it was loaded as, and its running container. */
export type WokenInstance = { agent: AgentRow; sandbox: SandboxHandle };

/** An instance's seat, and the machine under whose directory its home is stored. */
export type InstanceHome = AgentSeat & { homeMachineId: string };

/** An instance as its home is found by. */
export type StoredHome = Pick<InstanceRow, "id" | "home_machine_id">;

/** The db/ functions the machines read agents and keep their state through. */
export type AgentMachinesDatabase = {
  getAgent: BoundQuery<typeof getAgent>;
  setMachineHarnesses: BoundQuery<typeof setMachineHarnesses>;
  assignMachine: BoundQuery<typeof assignMachine>;
  listInstances: BoundQuery<typeof listInstances>;
  listMachineInstances: BoundQuery<typeof listMachineInstances>;
};

/** The db/ functions the machines read agents and keep their state through, on `db`. */
export function agentMachinesDatabase(db: Queryable): AgentMachinesDatabase {
  return {
    getAgent: bindQuery(db, getAgent),
    setMachineHarnesses: bindQuery(db, setMachineHarnesses),
    assignMachine: bindQuery(db, assignMachine),
    listInstances: bindQuery(db, listInstances),
    listMachineInstances: bindQuery(db, listMachineInstances),
  };
}

/** What the machines are run with, built once by the loop. */
export type AgentMachinesServices = {
  db: AgentMachinesDatabase;
  sandboxes: GenerationSandboxes;
  /** Where machine directories are kept when the provider names no host for a machine. */
  workspaceRoot: string;
  generations: ActiveGenerations;
  /** The containers the instances run in. */
  runtimes: InstanceRuntimes;
};

/**
 * The machines the agents of one loop run on: the homes stored on them, each instance's container
 * woken for work or a view, and the Chrome and terminal in it.
 */
export class AgentMachines {
  readonly db: AgentMachinesDatabase;
  readonly sandboxes: GenerationSandboxes;
  readonly workspaceRoot: string;
  private readonly generations: ActiveGenerations;
  private readonly runtimes: InstanceRuntimes;
  /** Instances whose Chrome started for the generation under way. */
  private readonly browsing = new Set<string>();
  /** Operators' open terminal and browser connections, by instance, closed when it goes. */
  private readonly connections = new Map<string, Set<() => void>>();
  /** The harness list each machine's row was last given. */
  private readonly harnessReports = new Map<string, string>();
  private readonly cleanup: InstanceCleanup;
  private readonly pools: MachinePools;

  constructor(services: AgentMachinesServices) {
    this.db = services.db;
    this.sandboxes = services.sandboxes;
    this.workspaceRoot = services.workspaceRoot;
    this.generations = services.generations;
    this.runtimes = services.runtimes;
    this.cleanup = new InstanceCleanup({ runtimes: this.runtimes, machines: this });
    this.pools = new MachinePools(services);
  }

  /**
   * The container a generation of the instance `agent` was loaded as runs in, at the instance's
   * current size. Like every start of a container, it takes the agent's lifecycle lock shared and
   * reads the instance under it, so none starts on a home that a deletion, a removal or a login
   * copy is at work on.
   */
  async sandboxForGeneration({ id: agentId, instance_id: instanceId }: AgentRow): Promise<SandboxHandle> {
    return this.generations.withLifecycle(agentId, "shared", async () => {
      const agent = await this.generations.runnableAgent(agentId, instanceId);
      const sandbox = await this.runtimes.start(agent);
      this.reportHarnesses(agent.machine_id);
      return sandbox;
    });
  }

  /**
   * The container of the instance `agent` was loaded as, as the last reconciliation left it; null
   * when it is stopped, or on a host that pass could not read.
   */
  async runningSandbox(agent: AgentRow): Promise<SandboxHandle | null> {
    return this.runtimes.isUnread(agent.home_machine_id) ? null : this.runtimes.connect(agent);
  }

  /** Starts the agent's Chrome for a browser call, once a generation. */
  async ensureRunBrowser(agent: AgentRow, sandbox: SandboxHandle): Promise<void> {
    if (!this.browsing.has(agent.instance_id)) {
      await this.startAgentBrowser(agent, sandbox);
      this.browsing.add(agent.instance_id);
    }
  }

  /** An instance whose generation ended, as `InstanceRuntimes.release` takes it. */
  releaseInstance(seat: Pick<InstanceRef, "agentId" | "instanceId">): void {
    this.browsing.delete(seat.instanceId);
    this.runtimes.release(seat.agentId, seat.instanceId);
  }

  /**
   * A machine's size changed: its idle instances whose container no longer fits stop now, a busy
   * one once its generation ends. Each starts again in the pool of the new size.
   */
  async machineChanged(machineId: string): Promise<void> {
    await this.runtimes.replace({ machineId });
  }

  /** Runs `work` with the machine's pool empty and starts in it waiting, as `MachinePools.withEmptyPool` does. */
  async withEmptyPool<T>(machine: PoolMachine, work: (heldAgents: ReadonlySet<string>) => Promise<T>): Promise<T> {
    return this.pools.withEmptyPool(machine, work);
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
    if (this.sandboxes.cleanup) return this.sandboxes.cleanup.destroy(target);
    const workspace = new MountedWorkspace(this.workspaceRoot, machineId);
    if (this.sandboxes.workspace || this.sandboxes.machineHost || !sameWorker(workspace.identity, target)) {
      throw new SandboxError("cleanup target changed");
    }
    await workspace.removeMachine();
  }

  /**
   * The agent's config changed: its idle instances whose container no longer fits it stop now, a
   * busy one once its generation ends. Each starts again as the config describes.
   */
  async agentChanged(agentId: string): Promise<void> {
    await this.runtimes.replace({ agentId });
  }

  /**
   * The Chrome of one instance of the agent, its primary by default, for the Browser tab: its
   * container running, its display and noVNC up. A named instance must be the agent's and `ready`.
   */
  async ensureBrowser(agentId: string, instanceId?: string): Promise<unknown> {
    // A browser start takes the agent's lifecycle lock shared, so it never starts on a profile
    // that an add, a removal, a login copy, or a move replaces. The seat is read under the lock
    // too: one read before it could name an instance removed while it waited.
    return this.generations.withLifecycle(agentId, "shared", async () => {
      const agent = await this.generations.runnableAgent(agentId, instanceId);
      if (!this.validConfig(agent).browser) {
        throw new RunRequestError(409, "browser is not enabled");
      }
      const sandbox = await this.wakeAgent(agent);
      await this.startAgentBrowser(agent, sandbox);
      return sandbox;
    });
  }

  /** Starts the agent's Chrome in its container. */
  private async startAgentBrowser(agent: AgentRow, sandbox: SandboxHandle): Promise<void> {
    try {
      await this.sandboxes.startBrowser(sandbox, agentSeat(agent));
    } catch (error) {
      if (error instanceof SandboxError) {
        throw new RunRequestError(503, error.message);
      }
      throw error;
    }
  }

  /** The noVNC target of the instance's Chrome, its seat and container read under the shared lifecycle lock. */
  async browserProxyTarget(agentId: string, instanceId?: string): Promise<ProxyTarget> {
    return this.generations.withLifecycle(agentId, "shared", async () => {
      const agent = await this.generations.runnableAgent(agentId, instanceId);
      const sandbox = await this.runtimes.connect(agent);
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

  /** Starts one instance of the agent, its primary by default, and the terminal in its home. */
  async ensureCli(agentId: string, instanceId?: string): Promise<unknown> {
    // A CLI start takes the agent's lifecycle lock shared, like a browser start: never in a home
    // that an add, a removal, a login copy, or a move replaces, and never on a seat read before it.
    return this.withInstance(agentId, instanceId, async ({ agent, sandbox }) => {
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
   * What `work` returns on one instance of the agent, its primary by default, and its container,
   * woken. The agent's lifecycle lock is held shared from before the instance is read until
   * `work` ends.
   */
  async withInstance<T>(
    agentId: string,
    instanceId: string | undefined,
    work: (instance: WokenInstance) => Promise<T>,
  ): Promise<T> {
    return this.generations.withLifecycle(agentId, "shared", async () => {
      const agent = await this.generations.runnableAgent(agentId, instanceId);
      return work({ agent, sandbox: await this.wakeAgent(agent) });
    });
  }

  /**
   * The container of the instance `agent` was loaded as, running: as it is while the instance
   * generates, and otherwise started, with its home ready and its idle stop armed. The caller
   * holds the agent's lifecycle lock, and read `agent` under it.
   */
  private async wakeAgent(agent: AgentRow): Promise<SandboxHandle> {
    const config = this.validConfig(agent);
    try {
      await (await this.workspace(agent.home_machine_id)).prepare(agent.instance_id, config.browser);
    } catch (error) {
      throw new RunRequestError(503, errorMessage(error));
    }
    if (this.generations.isInstanceClaimed(agent.instance_id)) {
      const sandbox = await this.runtimes.connect(agent);
      if (sandbox === null) {
        throw new RunRequestError(503, "sandbox is not running");
      }
      return sandbox;
    }
    let sandbox: SandboxHandle;
    try {
      sandbox = await this.runtimes.start(agent);
    } catch (error) {
      if (error instanceof SandboxError) {
        throw new RunRequestError(503, error.message);
      }
      throw error;
    }
    if (!this.generations.isInstanceClaimed(agent.instance_id)) {
      this.runtimes.armIdle(agent.id, agent.instance_id);
    }
    this.reportHarnesses(agent.machine_id);
    return sandbox;
  }

  /**
   * Keeps on the machine's row the harness CLIs its containers carry, as the provider read them
   * when it last created one.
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
   * waits is never answered with the deleted seat.
   */
  async cliProxyTarget(agentId: string, instanceId?: string): Promise<ProxyTarget> {
    return this.generations.withLifecycle(agentId, "shared", async () => {
      const agent = await this.generations.runnableAgent(agentId, instanceId);
      const sandbox = await this.runtimes.connect(agent);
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

  /** Operator input on a proxied Browser or CLI view counts as activity of the instance it shows. */
  touchSandbox(agentId: string, instanceId: string = agentId): void {
    this.runtimes.touch(agentId, instanceId);
  }

  /**
   * An operator's connection to an instance's terminal or browser ended: its home, which they may
   * have changed, is measured under the agent's shared lifecycle lock. An instance that is gone or
   * stopped has nothing to measure.
   */
  async sessionEnded(agentId: string, instanceId: string): Promise<void> {
    if (isInstanceId(instanceId)) {
      const measured = this.generations.withLifecycle(agentId, "shared", () => this.runtimes.measureHome(instanceId));
      logOperationFailure(await measured, "warn");
    }
  }

  /** Each instance of the agent, in any state, with where its home is stored. */
  async instanceHomes(agent: AgentRow): Promise<InstanceHome[]> {
    const seat = agentSeat(agent);
    return (await this.db.listInstances(agent.id)).map((instance) => ({
      ...seat, instanceId: instance.id, homeMachineId: instance.home_machine_id,
    }));
  }

  /** Stops every instance of the agent and removes their homes, as `InstanceCleanup.removeAgent` does. */
  async removeAgent(agent: AgentRow): Promise<OperationFailure | null> {
    return this.cleanup.removeAgent(agent);
  }

  /** Stops every instance of the agent, every home kept, as `InstanceCleanup.stopAgent` does. */
  async stopAgent(agent: AgentRow): Promise<OperationFailure | null> {
    return this.cleanup.stopAgent(agent);
  }

  /** Removes the homes of an agent whose instances stopped, as `InstanceCleanup.removeAgentHomes` does. */
  async removeAgentHomes(agent: AgentRow): Promise<OperationFailure | null> {
    return this.cleanup.removeAgentHomes(agent);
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
  closeConnections(instanceId: string): void {
    const open = this.connections.get(instanceId);
    this.connections.delete(instanceId);
    for (const close of open ?? []) close();
  }

  /** Makes an added instance's home, empty, as a new agent's is. */
  async prepareInstanceHome(agent: AgentRow, instance: StoredHome): Promise<void> {
    await (await this.workspace(instance.home_machine_id)).prepare(instance.id, agent.config.browser === true);
  }

  /**
   * Replaces the destination instance's browser profile with a copy of the source's, both
   * instances stopped first. Refused before anything changes on a provider that cannot copy
   * between homes, and while the last reconciliation did not read the host of the homes, where a
   * container that serves the whole machine may still mount them; a failed copy leaves the
   * destination's profile as it was.
   */
  async copyBrowserProfile(agent: AgentRow, source: StoredHome, destination: StoredHome): Promise<void> {
    const workspace = await this.workspace(destination.home_machine_id);
    if (!workspace.copyBetween) {
      throw new RunRequestError(409, "this machine's provider cannot copy logins between instances");
    }
    if ([source, destination].some((home) => this.runtimes.isUnread(home.home_machine_id))) {
      throw new RunRequestError(503, "the host of these instances cannot be read now, and nothing was copied; try again");
    }
    for (const { id: instanceId } of [source, destination]) {
      const failure = await this.runtimes.stop({ ...agentSeat(agent), instanceId });
      if (failure !== null) {
        logOperationFailure(failure);
        throw new RunRequestError(503, "could not stop the instances to copy the browser profile; nothing was copied");
      }
    }
    await workspace.copyBetween(source.id, destination.id, [BROWSER_PROFILE]);
  }

  /** Stops one instance and removes its home, as `InstanceCleanup.removeInstanceHome` does. */
  async removeInstanceHome(agent: AgentRow, instance: StoredHome): Promise<OperationFailure | null> {
    return this.cleanup.removeInstanceHome({
      ...agentSeat(agent), instanceId: instance.id, homeMachineId: instance.home_machine_id,
    });
  }

  /**
   * Assigns the agent, every instance with it, to another machine of its organisation, whatever it
   * does: a running instance keeps its container, and its next start is in the new machine's pool.
   * Its homes stay where they are, so both machines must be on one worker.
   */
  async assignMachine(agentId: string, machineId: string, limits: MachineAssignmentLimits = {}): Promise<void> {
    await this.generations.withLifecycle(agentId, "exclusive", async () => {
      const agent = await this.db.getAgent(agentId);
      if (agent === null) {
        throw new RunRequestError(404, "agent not found");
      }
      const homes = await this.workspace(agent.home_machine_id);
      const target = await this.workspace(machineId);
      if (!sameWorker(homes.identity, target.identity)) {
        throw new RunRequestError(409, "that machine is on another host than the agent's home");
      }
      if (!(await this.db.assignMachine(agentId, machineId, limits))) {
        throw new RunRequestError(404, "agent not found");
      }
    });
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
   * The home of the instance `agent` was loaded as, on the host: its folder in the directory of
   * the machine it is stored under; refused for an agent that is gone.
   */
  async agentWorkspace(agent: AgentRow | null): Promise<WorkspaceDir> {
    if (agent === null) throw new AgentGoneError();
    return (await this.workspace(agent.home_machine_id)).files(agent.instance_id);
  }
}

type ProxyTarget = [string, Record<string, string>, (() => Promise<boolean>)?];

function proxyTarget(sandbox: SandboxHandle, target: [string, Record<string, string>]): ProxyTarget {
  return sandbox.control ? [...target, sandbox.control.current] : target;
}
