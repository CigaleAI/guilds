import { writeLog } from "../observability/log.js";
import { AdmissionConflictError, type AdmissionCoordinator } from "../admission/coordinator.js";
import { getAgent, type AgentRow } from "../db/agents.js";
import { getOpenBlockingIssue } from "../db/blocking-issues.js";
import { listInstances, type InstanceRow } from "../db/instances.js";
import { countActiveRunsByInstance } from "../db/runs.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import { AsyncEvent } from "../lib/event.js";
import { isInstanceId } from "../lib/instance-ids.js";
import { executionLimits, type OrgPolicy } from "../policy/index.js";
import type { SandboxHandle } from "../sandbox/sdk.js";
import { CancelEvent } from "../toolbox/index.js";
import { dispatchOrder, firstEligible, leastLoaded, type DispatchInstance } from "./dispatch.js";
import { AgentDisabledError, ConflictError, RunRequestError } from "./errors.js";

/** The refusal of a routine run while another run of the same routine generates. */
export const ROUTINE_RUNNING = "the routine is already running";

/** The db/ functions the generations in progress read their agents and what disables them through. */
export type ActiveGenerationsDatabase = {
  getAgent: BoundQuery<typeof getAgent>;
  getOpenBlockingIssue: BoundQuery<typeof getOpenBlockingIssue>;
  listInstances: BoundQuery<typeof listInstances>;
  countActiveRunsByInstance: BoundQuery<typeof countActiveRunsByInstance>;
};

/** The db/ functions the generations in progress read their agents and what disables them through, on `db`. */
export function activeGenerationsDatabase(db: Queryable): ActiveGenerationsDatabase {
  return {
    getAgent: bindQuery(db, getAgent),
    getOpenBlockingIssue: bindQuery(db, getOpenBlockingIssue),
    listInstances: bindQuery(db, listInstances),
    countActiveRunsByInstance: bindQuery(db, countActiveRunsByInstance),
  };
}

/** The instance a busy check names, with its guild when known. */
export type InstanceSeat = Pick<InstanceRef, "agentId" | "instanceId"> & { guildId?: string };

/** A seat a generation may claim: one instance of an agent, on its machine, in its guild. */
export type InstanceRef = {
  agentId: string;
  instanceId: string;
  guildId: string;
  machineId: string | null;
};

/** An instance as dispatch reads it, with the machine a claim on it names. */
type SeatInstance = DispatchInstance & Pick<InstanceRow, "machine_id">;

/**
 * An instance claimed for one run: unavailable to every other caller from `claim` until its
 * holder calls `release` (any failure before `begin`) or the generation ends. Only the holder of
 * this object promotes or releases it.
 */
export type Claim = InstanceRef & {
  readonly runId: string;
  readonly scheduleId: string | null;
  /** The organisation whose admission slot revalidation took, keyed by instance id. */
  admittedOrg: string | null;
  state: "claimed" | "begun" | "released";
  /** `lockGeneration` right after the claim was released without beginning; null until then. */
  releasedAt: number | null;
};

/** A run that generates: its claim, how it is cancelled, and the work in flight for it. */
type ActiveRun = {
  claim: Claim;
  cancel: CancelEvent;
  task: Promise<void> | null;
  settling: Promise<void> | null;
  command: [SandboxHandle, string] | null;
};

/** How an operation takes an agent's lifecycle lock: alone, or beside other shared ones. */
export type LifecycleMode = "shared" | "exclusive";

type LifecycleLock = { exclusive: boolean; shared: number };

/**
 * The generations in progress on one loop, and the one protocol generations and maintenance
 * share. Each instance of an agent generates one run at a time: a caller claims an instance
 * (`claim`), revalidates outside the protocol, and turns the claim into a generation (`begin`)
 * or gives it back (`release`). A hold on an instance, an agent, or a guild makes those seats
 * unavailable to claims, and is refused while one of them is claimed. Each agent's lifecycle
 * lock, shared or exclusive, keeps maintenance operations on it one at a time. Every decision is
 * made synchronously on in-memory state, so a claim and a hold never both succeed. Each release,
 * an admission slot's included, bumps `lockGeneration` and wakes whoever waits for one.
 */
export class ActiveGenerations {
  lockGeneration = 0;
  private readonly runs = new Map<string, ActiveRun>();
  /** The claim on each claimed instance, by instance id. */
  private readonly claims = new Map<string, Claim>();
  /** The run each reserved schedule's claim was made for. */
  private readonly schedules = new Map<string, string>();
  private readonly heldInstances = new Set<string>();
  private readonly heldAgents = new Set<string>();
  private readonly deletingGuilds = new Set<string>();
  private readonly lifecycle = new Map<string, LifecycleLock>();
  private readonly released = new AsyncEvent();

  constructor(
    private readonly db: ActiveGenerationsDatabase,
    private readonly admission: AdmissionCoordinator,
    private readonly policy: OrgPolicy,
  ) {
    admission.onSlotRelease(() => this.notifyRelease());
  }

  isGenerating(runId: string): boolean {
    return this.runs.has(runId);
  }

  /** Whether any instance of the agent is claimed or generates, or maintenance holds the agent. */
  isAgentBusy(agentId: string): boolean {
    return this.heldAgents.has(agentId) || this.isAgentGenerating(agentId);
  }

  /** Whether any instance of the agent is claimed or generates. */
  isAgentGenerating(agentId: string): boolean {
    for (const claim of this.claims.values()) {
      if (claim.agentId === agentId) {
        return true;
      }
    }
    return false;
  }

  /** Whether maintenance holds the agent or one of its instances, so the agent view reads `held`. */
  isAgentHeld(agentId: string, instanceIds: readonly string[] = [agentId]): boolean {
    return this.heldAgents.has(agentId) || instanceIds.some((id) => this.heldInstances.has(id));
  }

  /** Whether the instance is claimed, or held by its own, its agent's, or its guild's hold. */
  /** Whether a run of the schedule holds its reservation, from its claim to the end of its generation. */
  isScheduleReserved(scheduleId: string): boolean {
    return this.schedules.has(scheduleId);
  }

  isInstanceBusy(seat: InstanceSeat): boolean {
    return !this.isAvailable({ guildId: "", machineId: null, ...seat });
  }

  isDeletingGuild(guildId: string): boolean {
    return this.deletingGuilds.has(guildId);
  }

  /** Whether an instance on this machine is claimed or generates, the instance `except` aside. */
  isMachineBusy(machineId: string, except?: string): boolean {
    for (const claim of this.claims.values()) {
      if (claim.machineId === machineId && claim.instanceId !== except) {
        return true;
      }
    }
    return false;
  }

  /** Whether a claim on the seat would succeed now. */
  private isAvailable(seat: InstanceRef): boolean {
    return (
      !this.claims.has(seat.instanceId) &&
      !this.heldInstances.has(seat.instanceId) &&
      !this.heldAgents.has(seat.agentId) &&
      !this.deletingGuilds.has(seat.guildId)
    );
  }

  /**
   * Claims the first of `candidates`, in dispatch order, that is neither claimed nor held and
   * whose agent and guild are not held, for `runId`. A claim for a schedule also reserves it
   * until the generation ends, so a second claim for it returns null. Null is the busy outcome.
   * A run that already holds a claim is refused with `ConflictError`.
   */
  claim(
    candidates: readonly InstanceRef[],
    runId: string,
    scheduleId: string | null = null,
  ): Claim | null {
    if (this.runs.has(runId) || [...this.claims.values()].some((claim) => claim.runId === runId)) {
      throw new ConflictError("generation already in progress");
    }
    if (scheduleId !== null && this.schedules.has(scheduleId)) {
      return null;
    }
    const seat = candidates.find((candidate) => this.isAvailable(candidate));
    if (seat === undefined) {
      return null;
    }
    const claim: Claim = { ...seat, runId, scheduleId, admittedOrg: null, state: "claimed", releasedAt: null };
    this.claims.set(seat.instanceId, claim);
    if (scheduleId !== null) {
      this.schedules.set(scheduleId, runId);
    }
    return claim;
  }

  /**
   * Revalidates a claim outside the protocol: the instance is still `ready` on the same machine,
   * the agent has no open blocking issue, and its organisation's concurrent-generation limit
   * admits it, keyed by instance id. Any refusal releases the claim and throws: `ConflictError`
   * when the instance changed or was removed or the plan is full, 404 for a missing agent, `AgentDisabledError` for a blocking issue.
   */
  async revalidate(claim: Claim): Promise<void> {
    try {
      const blocking = await this.db.getOpenBlockingIssue(claim.agentId);
      if (blocking !== null) {
        throw new AgentDisabledError(blocking.summary);
      }
      const agent = isInstanceId(claim.instanceId) ? await this.db.getAgent(claim.agentId, claim.instanceId) : null;
      if (agent === null) {
        await this.refuseVanishedInstance(claim.agentId);
      }
      if (!agent?.org_id) {
        throw new RunRequestError(404, "agent not found");
      }
      if (agent.deleting_at) {
        throw new RunRequestError(404, "agent is being deleted");
      }
      if (agent.instance_state !== "ready" || agent.machine_id !== claim.machineId) {
        throw new ConflictError("instance is not ready");
      }
      this.assertClaimed(claim);
      await this.admit(claim, agent.org_id);
      this.assertClaimed(claim);
    } catch (error) {
      this.release(claim);
      throw error;
    }
  }

  /**
   * Refuses a claim whose instance is gone: removed after the candidates were listed, so the seat
   * is lost but the agent is not. A missing agent stays 404; a lost seat is busy (`ConflictError`).
   */
  private async refuseVanishedInstance(agentId: string): Promise<never> {
    const agent = await this.db.getAgent(agentId);
    if (!agent?.org_id) {
      throw new RunRequestError(404, "agent not found");
    }
    if (agent.deleting_at) {
      throw new RunRequestError(404, "agent is being deleted");
    }
    throw new ConflictError("instance was removed");
  }

  /** Turns the claim into a running generation of its run. */
  begin(claim: Claim): void {
    this.assertClaimed(claim);
    claim.state = "begun";
    this.runs.set(claim.runId, {
      claim,
      cancel: new CancelEvent(),
      task: null,
      settling: null,
      command: null,
    });
  }

  /**
   * Gives back a claim that did not begin: the instance, its schedule, and the admission slot
   * revalidation took. Its `releasedAt` is recorded in the same step, so every later release is
   * numbered above it. Releasing twice, or after `begin`, does nothing.
   */
  release(claim: Claim): void {
    if (claim.state !== "claimed") {
      return;
    }
    this.free(claim);
    claim.releasedAt = this.lockGeneration;
  }

  /**
   * Admits a generation of the run on the agent's instance (its primary by default): claims it,
   * revalidates, and begins. A claimed or held instance is refused with `ConflictError`, an agent
   * with an open blocking issue with `AgentDisabledError`. Returns the machine it generates on.
   */
  async start(
    runId: string,
    agentId: string,
    instanceId: string = agentId,
    scheduleId: string | null = null,
  ): Promise<string | null> {
    if (this.runs.has(runId)) {
      throw new ConflictError("generation already in progress");
    }
    const agent = isInstanceId(instanceId) ? await this.db.getAgent(agentId, instanceId) : null;
    if (agent === null) {
      throw new RunRequestError(404, "agent not found");
    }
    const claim = this.claim(
      [
        {
          agentId,
          instanceId: agent.instance_id,
          guildId: agent.guild_id,
          machineId: agent.machine_id,
        },
      ],
      runId,
      scheduleId,
    );
    if (claim === null) {
      throw new ConflictError(scheduleId !== null && this.schedules.has(scheduleId) ? ROUTINE_RUNNING : "agent is already generating");
    }
    await this.revalidate(claim);
    this.begin(claim);
    return claim.machineId;
  }

  private assertClaimed(claim: Claim): void {
    if (claim.state !== "claimed" || this.claims.get(claim.instanceId) !== claim) {
      throw new ConflictError("instance claim was released");
    }
  }

  private free(claim: Claim): void {
    claim.state = "released";
    if (this.claims.get(claim.instanceId) === claim) {
      this.claims.delete(claim.instanceId);
    }
    if (claim.scheduleId !== null && this.schedules.get(claim.scheduleId) === claim.runId) {
      this.schedules.delete(claim.scheduleId);
    }
    if (claim.admittedOrg !== null) {
      this.admission.release("agent", claim.instanceId);
      claim.admittedOrg = null;
    }
    this.notifyRelease();
  }

  /**
   * Claims the instance new work of the agent goes to, for `runId`: the first available of its
   * instances in dispatch order, reserving `scheduleId` when given. Work pinned to
   * `pinnedInstanceId` is claimed on that instance alone. Null is the busy outcome.
   */
  async claimInstance(
    runId: string,
    agentId: string,
    pinnedInstanceId: string | null,
    scheduleId: string | null,
  ): Promise<Claim | null> {
    const agent = await this.db.getAgent(agentId);
    if (agent === null) {
      throw new RunRequestError(404, "agent not found");
    }
    const instances = dispatchOrder(await this.dispatchable(agent, pinnedInstanceId), agent.config);
    const candidates = instances.map((instance) => ({
      agentId,
      instanceId: instance.id,
      guildId: agent.guild_id,
      machineId: instance.machine_id,
    }));
    return this.claim(candidates, runId, scheduleId);
  }

  /**
   * Whether new work of the agent, pinned to `pinnedInstanceId` when given, would find an instance
   * available now; false for a missing agent.
   */
  async hasAvailableInstance(agentId: string, pinnedInstanceId: string | null = null): Promise<boolean> {
    const agent = await this.db.getAgent(agentId);
    return agent !== null && (await this.dispatchOn(agent, pinnedInstanceId)) !== null;
  }

  private async dispatchOn(agent: AgentRow, pinnedInstanceId: string | null): Promise<string | null> {
    const agentId = agent.id;
    return firstEligible(await this.dispatchable(agent, pinnedInstanceId), agent.config, (instanceId) =>
      this.isAvailable({ agentId, instanceId, guildId: agent.guild_id, machineId: null }),
    );
  }

  /** The instances new work of the agent may go to: `pinnedInstanceId` alone when given. */
  private async dispatchable(agent: AgentRow, pinnedInstanceId: string | null): Promise<SeatInstance[]> {
    const listed = await this.listedOrPrimary(agent);
    return pinnedInstanceId === null ? listed : listed.filter((instance) => instance.id === pinnedInstanceId);
  }

  /** The `ready` instance of the agent with the fewest active runs, for a run opened without a message. */
  async idleInstance(agentId: string): Promise<string | null> {
    const agent = await this.db.getAgent(agentId);
    if (agent === null) {
      throw new RunRequestError(404, "agent not found");
    }
    const instances = await this.listedOrPrimary(agent);
    const active = await this.db.countActiveRunsByInstance(agentId);
    return leastLoaded(instances, (instanceId) => active.get(instanceId) ?? 0);
  }

  /** The agent's instances; its primary, as its row carries it, when none is listed. */
  private async listedOrPrimary(agent: AgentRow): Promise<SeatInstance[]> {
    const instances = await this.db.listInstances(agent.id);
    if (instances.length) {
      return instances;
    }
    const primary = {
      id: agent.instance_id,
      ordinal: agent.instance_ordinal,
      state: agent.instance_state,
      harness_logins: agent.harness_logins,
      machine_id: agent.machine_id,
    };
    return [primary];
  }

  /** The agent, refused while it is missing or its guild is being deleted. */
  async runnableAgent(agentId: string, instanceId?: string): Promise<AgentRow> {
    if (instanceId !== undefined) {
      return this.runnableInstance(agentId, instanceId);
    }
    const agent = await this.db.getAgent(agentId);
    if (agent === null) {
      throw new RunRequestError(404, "agent not found");
    }
    if (this.deletingGuilds.has(agent.guild_id)) {
      throw new RunRequestError(409, "guild is being deleted");
    }
    await executionLimits(this.policy, agent.org_id);
    return agent;
  }

  /**
   * One instance of the agent, as a row of the agent, for a view that names it: refused with 404
   * unless it is the agent's and `ready`, so a tab left open never reaches a later instance.
   */
  private async runnableInstance(agentId: string, instanceId: string): Promise<AgentRow> {
    const agent = isInstanceId(instanceId) ? await this.db.getAgent(agentId, instanceId) : null;
    if (agent === null || agent.instance_id !== instanceId || agent.instance_state !== "ready" || agent.deleting_at) {
      throw new RunRequestError(404, "instance not found");
    }
    return this.runnableAgent(agentId).then(() => agent);
  }

  runIds(): string[] {
    return [...this.runs.keys()];
  }

  runIdsOf(agentId: string): string[] {
    return [...this.runs]
      .filter(([, run]) => run.claim.agentId === agentId)
      .map(([runId]) => runId);
  }

  agentOf(runId: string): string | null {
    return this.runs.get(runId)?.claim.agentId ?? null;
  }

  /** The instance the run generates on. */
  instanceOf(runId: string): string | null {
    return this.runs.get(runId)?.claim.instanceId ?? null;
  }

  /** The organisation the run's instance was admitted under. */
  orgOf(runId: string): string | null {
    return this.runs.get(runId)?.claim.admittedOrg ?? null;
  }

  cancelEvent(runId: string): CancelEvent | null {
    return this.runs.get(runId)?.cancel ?? null;
  }

  isCancelled(runId: string): boolean {
    return this.runs.get(runId)?.cancel.aborted ?? false;
  }

  /** The command the run waits on in its sandbox, which a cancel interrupts. */
  command(runId: string): [SandboxHandle, string] | null {
    return this.runs.get(runId)?.command ?? null;
  }

  trackCommand(runId: string, sandbox: SandboxHandle, executionId: string | null): void {
    const run = this.runs.get(runId);
    if (run) {
      run.command = executionId ? [sandbox, executionId] : null;
    }
  }

  task(runId: string): Promise<void> | null {
    return this.runs.get(runId)?.task ?? null;
  }

  setTask(runId: string, task: Promise<void>): void {
    const run = this.runs.get(runId);
    if (run) {
      run.task = task;
    }
  }

  /** The run's cancel settlement, started by `settle` the first time it is asked for. */
  settlement(runId: string, settle: () => Promise<void>): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) {
      return settle();
    }
    run.settling ??= settle();
    return run.settling;
  }

  /** Takes the claim's admission slot, keyed by instance id, under its organisation's limit on concurrent runs. */
  private async admit(claim: Claim, orgId: string): Promise<void> {
    const max = (await executionLimits(this.policy, orgId)).maxConcurrentRuns ?? undefined;
    try {
      await this.admission.acquire("agent", claim.instanceId, orgId, max);
    } catch (error) {
      if (error instanceof AdmissionConflictError) {
        writeLog("info", "generation refused: the plan's concurrent runs are taken", {
          agent_id: claim.agentId,
          instance_id: claim.instanceId,
          run_id: claim.runId,
          operation: "generation.admit",
        });
        throw new ConflictError(error.message);
      }
      throw error;
    }
    if (claim.state !== "claimed" || this.claims.get(claim.instanceId) !== claim) {
      // The claim was released while the slot was taken: the slot goes back at once.
      this.admission.release("agent", claim.instanceId);
      return;
    }
    claim.admittedOrg = orgId;
  }

  /** Ends the run's generation and frees its instance. Returns the machine it generated on. */
  end(runId: string): string | null {
    const run = this.runs.get(runId);
    this.runs.delete(runId);
    if (!run) {
      this.notifyRelease();
      return null;
    }
    this.free(run.claim);
    return run.claim.machineId;
  }

  /** Holds one idle instance while maintenance works on it; refused while it is claimed. */
  holdInstance(instanceId: string): void {
    if (this.claims.has(instanceId)) {
      throw new RunRequestError(409, "instance is already generating");
    }
    if (this.heldInstances.has(instanceId)) {
      throw new RunRequestError(409, "instance is already held");
    }
    this.heldInstances.add(instanceId);
  }

  releaseInstance(instanceId: string): void {
    this.heldInstances.delete(instanceId);
    this.notifyRelease();
  }

  /**
   * Holds an idle agent while it is deleted, renamed, or moved: no instance of it, those added
   * later included, is claimed until the hold goes. Refused while any of its instances is claimed.
   */
  holdAgent(agentId: string): void {
    if (this.isAgentBusy(agentId)) {
      throw new RunRequestError(409, "agent is already generating");
    }
    this.heldAgents.add(agentId);
  }

  releaseAgent(agentId: string): void {
    this.heldAgents.delete(agentId);
    this.notifyRelease();
  }

  /** Holds a guild and its idle agents while the guild is deleted; refused while a member's instance is claimed. */
  holdGuild(guildId: string, agentIds: string[]): void {
    if (this.deletingGuilds.has(guildId)) {
      throw new RunRequestError(409, "guild is already being deleted");
    }
    if (agentIds.some((agentId) => this.isAgentBusy(agentId))) {
      throw new RunRequestError(409, "a member agent is already generating");
    }
    if ([...this.claims.values()].some((claim) => claim.guildId === guildId)) {
      throw new RunRequestError(409, "a member agent is already generating");
    }
    this.deletingGuilds.add(guildId);
    for (const agentId of agentIds) {
      this.heldAgents.add(agentId);
    }
  }

  releaseGuild(guildId: string, agentIds: string[]): void {
    for (const agentId of agentIds) {
      this.heldAgents.delete(agentId);
    }
    this.deletingGuilds.delete(guildId);
    this.notifyRelease();
  }

  /**
   * Takes the agent's lifecycle lock, waiting while it is taken in a way that excludes `mode`:
   * an exclusive lock waits for every holder, a shared one for an exclusive holder. Returns the
   * release, which is idempotent.
   */
  async lockLifecycle(agentId: string, mode: LifecycleMode): Promise<() => void> {
    for (;;) {
      const seen = this.lockGeneration;
      const lock = this.lifecycle.get(agentId) ?? { exclusive: false, shared: 0 };
      const free = mode === "exclusive" ? !lock.exclusive && lock.shared === 0 : !lock.exclusive;
      if (free) {
        if (mode === "exclusive") {
          lock.exclusive = true;
        } else {
          lock.shared += 1;
        }
        this.lifecycle.set(agentId, lock);
        let done = false;
        return () => {
          if (done) {
            return;
          }
          done = true;
          this.unlockLifecycle(agentId, mode);
        };
      }
      await this.waitForLockRelease(seen);
    }
  }

  /** Runs `work` under the agent's lifecycle lock in `mode`. */
  async withLifecycle<T>(agentId: string, mode: LifecycleMode, work: () => Promise<T>): Promise<T> {
    const unlock = await this.lockLifecycle(agentId, mode);
    try {
      return await work();
    } finally {
      unlock();
    }
  }

  private unlockLifecycle(agentId: string, mode: LifecycleMode): void {
    const lock = this.lifecycle.get(agentId);
    if (lock) {
      if (mode === "exclusive") {
        lock.exclusive = false;
      } else {
        lock.shared = Math.max(0, lock.shared - 1);
      }
      if (!lock.exclusive && lock.shared === 0) {
        this.lifecycle.delete(agentId);
      }
    }
    this.notifyRelease();
  }

  /** Resolves once a release happens after the one numbered `seen`. */
  async waitForLockRelease(seen: number): Promise<void> {
    while (this.lockGeneration <= seen) {
      this.released.clear();
      if (this.lockGeneration > seen) {
        return;
      }
      await this.released.wait();
    }
  }

  private notifyRelease(): void {
    this.lockGeneration += 1;
    this.released.set();
  }
}
