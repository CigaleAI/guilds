import type { AttachmentRef, AttachmentService } from "../attachments/index.js";
import type { ArtifactFiles } from "../artifacts/files.js";
import type { ArtifactStore } from "../artifacts/store.js";
import { browseService } from "../browse/service.js";
import { imageService } from "../images/service.js";
import { videoService } from "../videos/service.js";
import type { Queryable } from "../db/pg.js";
import type { RunRow } from "../db/runs.js";
import { runItem, runSummaryItem, type RunSummaryView, type RunView } from "../db/views.js";
import { guildGroupChat, type GroupChat } from "../groupchat/index.js";
import type { GroupDelivery, GroupRunner } from "../groupchat/delivery.js";
import type { GroupRouter } from "../groupchat/router.js";
import { guildIssues, type Issues } from "../issues/index.js";
import { sleep } from "../lib/event.js";
import { coreModelCredentials, type ModelCredentialsProvider } from "../llm/credentials.js";
import type { NotesStore } from "../notes/store.js";
import { errorMessage, errorName, writeLog } from "../observability/log.js";
import { OPEN_POLICY, watchExecution, type OrgPolicy } from "../policy/index.js";
import { SandboxError } from "../sandbox/sdk.js";
import { agentSchedules, type Schedules } from "../schedules/service.js";
import { agentScripts, type Scripts } from "../scripts/catalog.js";
import { defaultGroupRouter } from "../typesafe/group.js";
import { pendingWakeItem, type PendingWakeView } from "../wakes/item.js";
import { agentWakes, type Wakes } from "../wakes/service.js";
import { AdmissionCoordinator } from "../admission/coordinator.js";
import { ActiveGenerations, type Claim } from "./active-generations.js";
import { terminalCapOf } from "./caps.js";
import { generationDatabase, type GenerationDatabase } from "./database.js";
import { CodingRuns } from "./coding.js";
import { generationLive, ModelCompletion } from "./completion.js";
import { isAdmissionRefusal, logOperationFailure, RunRequestError, type OperationFailure } from "./errors.js";
import { RunEventBus } from "./events.js";
import { RunGenerator } from "./generate.js";
import { HarnessLoop } from "./harness-loop.js";
import { HarnessMcpServer } from "./harness-mcp.js";
import { runTakesMessages } from "./lifecycle.js";
import { INSTANCE_REMOVED, InstanceLifecycle } from "./instance-lifecycle.js";
import { AgentMachines, type GenerationSandboxes } from "./machines.js";
import { MemoryPressure } from "./memory-pressure.js";
import { HomeSizes } from "./home-sizes.js";
import { InstanceRuntimes } from "./runtimes.js";
import {
  generationArtifacts,
  RunPreparation,
  type ConnectorPool,
} from "./prepare.js";
import { RunSecrets } from "./run-secrets.js";
import { Runs } from "./runs.js";
import { ToolCalls } from "./tool-calls.js";
import { RunVideos } from "./videos.js";
import { RunWakes } from "./wakes.js";
import { toolServices, type ToolServices } from "../toolbox/services.js";
import { guildObjectives, type Objectives } from "../objectives/index.js";
import { runObjectives } from "../objectives/run.js";
import { operatorRequests, type OperatorRequests } from "../requests/index.js";
import { WorkspaceLimits } from "./workspace.js";
import type { GenerationArtifacts } from "./prepare.js";

/** How long an instance waits idle before it stops, and how often its scheduler wakes the due schedules. */
export type GenerationLoopTimings = { idleTimeoutMs: number; schedulerTickMs: number };

export const LOOP_TIMINGS: GenerationLoopTimings = { idleTimeoutMs: 5 * 60 * 1000, schedulerTickMs: 30_000 };

/** One run as its own page reads it: its view, and its pending wake-up, or null. */
export type RunDetailView = RunView & { pending_wake: PendingWakeView | null };

/**
 * What a generation loop runs with beside its database, built once at composition: its notes
 * and machines, and the services its runs call. A service left out takes core's own.
 */
export type GenerationLoopServices = {
  notes: NotesStore;
  /** Where machine directories are kept when the provider names no host for a machine. */
  workspaceRoot: string;
  /** The URL a sandbox reaches the orchestrator's MCP server at, which subscription agents' turns are given. */
  harnessMcpUrl: string;
  sandboxes: GenerationSandboxes;
  /** The pool runs list and call connection tools through. */
  mcp: ConnectorPool;
  /** Where the runs' tools and prompts read and write artifacts; none when the box keeps none. */
  artifacts?: ArtifactStore | null;
  files?: ArtifactFiles | null;
  attachments?: AttachmentService | null;
  /** The cap on generations this loop shares with Studio and Builder sessions. */
  admission?: AdmissionCoordinator;
  policy?: OrgPolicy;
  /** What a model provider is called with; core's own rows over `db` when absent. */
  credentials?: ModelCredentialsProvider;
  groupRouter?: GroupRouter;
};

/**
 * What a generation loop is built from: its services, the db/ functions it and its parts go
 * through, and the other domains its runs read and write through.
 */
export type GenerationLoopDeps = Omit<GenerationLoopServices, "artifacts"> & {
  db: GenerationDatabase;
  /** The artifact functions the runs' prompts are read through, on the loop's store. */
  artifacts: GenerationArtifacts | null;
  credentials: ModelCredentialsProvider;
  /** The chat the loop delivers group runs from; it asks the loop whether a guild is being deleted. */
  groupChat: GroupChat;
  /** The questions agents ask operators, posted through `groupChat`. */
  requests: OperatorRequests;
  /** The guilds' objectives, whose changes are published through `groupChat`. */
  objectives: Objectives;
  groupRouter: GroupRouter;
  issues: Issues;
  schedules: Schedules;
  scripts: Scripts;
  /** The runs' streams, which the tools publish on too. */
  events: RunEventBus;
  /** What the runs' tools call. */
  tools: ToolServices;
  /** The runs' pending wake-ups, whose changes are published on `events`. */
  wakes: Wakes;
};

/**
 * The generation loop: runs are created, generated, cancelled, resumed, and reconciled after
 * a restart here, each part of a generation in the module named for it, and agents, guilds,
 * and machines are deleted or moved without a generation under way on them.
 */
export class GenerationLoop implements GroupRunner {
  private readonly accessWatches = new Map<string, () => void>();
  db: GenerationDatabase;
  notes: NotesStore;
  mcp: ConnectorPool;
  groupChat: GroupChat;
  requests: OperatorRequests;
  objectives: Objectives;
  issues: Issues;
  schedules: Schedules;
  scripts: Scripts;
  artifacts: GenerationArtifacts | null;
  files: ArtifactFiles | null;
  attachments: AttachmentService | null;
  policy: OrgPolicy;
  credentials: ModelCredentialsProvider;
  private readonly admission: AdmissionCoordinator;
  generations: ActiveGenerations;
  events: RunEventBus;
  machines: AgentMachines;
  /** The containers the agents' instances run in. */
  runtimes: InstanceRuntimes;
  /** The processes ended in those containers for memory. */
  memory: MemoryPressure;
  /** Adds and removes the agents' instances. */
  instances: InstanceLifecycle;
  preparation: RunPreparation;
  completion: ModelCompletion;
  harness: HarnessLoop;
  /** The MCP server subscription agents' harness turns call their Guilds tools on. */
  harnessMcp: HarnessMcpServer;
  coding: CodingRuns;
  workspace: WorkspaceLimits;
  toolCalls: ToolCalls;
  secrets: RunSecrets;
  generator: RunGenerator;
  runs: Runs;
  wakes: Wakes;
  runWakes: RunWakes;
  runVideos: RunVideos;
  constructor(services: GenerationLoopDeps, timings: GenerationLoopTimings = LOOP_TIMINGS) {
    const { db, notes, workspaceRoot, sandboxes } = services;
    this.db = db;
    this.notes = notes;
    this.mcp = services.mcp;
    this.artifacts = services.artifacts;
    this.files = services.files ?? null;
    this.attachments = services.attachments ?? null;
    this.policy = services.policy ?? OPEN_POLICY;
    this.admission = services.admission ?? new AdmissionCoordinator();
    this.generations = new ActiveGenerations(db, this.admission, this.policy);
    this.events = services.events;
    this.credentials = services.credentials;
    const homes = new HomeSizes(db);
    this.runtimes = new InstanceRuntimes({ db, sandboxes, generations: this.generations, homes }, timings.idleTimeoutMs);
    this.memory = new MemoryPressure({ db, sandboxes, runtimes: this.runtimes, events: this.events });
    this.machines = new AgentMachines({ db, sandboxes, workspaceRoot, generations: this.generations, runtimes: this.runtimes });
    this.instances = new InstanceLifecycle({ db, machines: this.machines, generations: this.generations, runtimes: this.runtimes });
    const { groupRouter } = services;
    this.groupChat = services.groupChat;
    this.requests = services.requests;
    this.objectives = services.objectives;
    this.groupChat.bind(this);
    // An issue that changes may enable an agent with chat left to read: its guild's dispatcher looks again.
    this.groupChat.observe(async (guildId, ...[event]) => {
      if (event === "guild.issues.changed") {
        await this.groupChat.wake(guildId);
      }
    });
    this.issues = services.issues;
    this.schedules = services.schedules;
    this.scripts = services.scripts;
    this.preparation = new RunPreparation({
      db,
      notes,
      artifacts: this.artifacts,
      mcp: this.mcp,
      scripts: this.scripts,
      groupRouter,
      credentials: this.credentials,
      generations: this.generations,
      machines: this.machines,
    });
    this.completion = new ModelCompletion({
      db,
      generations: this.generations,
      events: this.events,
      policy: this.policy,
      credentials: this.credentials,
      attachments: this.attachments,
    });
    this.secrets = new RunSecrets(db, this.machines);
    const { tools } = services;
    this.coding = new CodingRuns({ db, machines: this.machines, events: this.events, tools });
    this.workspace = new WorkspaceLimits(db, this.events, this.generations, homes);
    this.toolCalls = new ToolCalls({
      db,
      mcp: this.mcp,
      events: this.events,
      generations: this.generations,
      machines: this.machines,
      tools,
    });
    this.harnessMcp = new HarnessMcpServer({ db, toolCalls: this.toolCalls }, services.harnessMcpUrl);
    this.harness = new HarnessLoop({
      db,
      events: this.events,
      machines: this.machines,
      mcp: this.harnessMcp,
      memory: this.memory,
      attachments: this.attachments,
    });
    this.wakes = services.wakes;
    this.runWakes = new RunWakes({
      db,
      events: this.events,
      generations: this.generations,
      starter: this,
      wakes: this.wakes,
    });
    this.runVideos = new RunVideos({
      db,
      credentials: this.credentials,
      events: this.events,
      generations: this.generations,
      machines: this.machines,
      starter: this,
      fetch,
    });
    this.runs = new Runs(
      {
        db,
        preparation: this.preparation,
        generations: this.generations,
        schedules: this.schedules,
        starter: this,
        wakes: this.runWakes,
        videos: this.runVideos,
      },
      timings.schedulerTickMs,
    );
    this.generator = new RunGenerator({
      ...(this.credentials.systemOneKey ? { systemOneKey: this.credentials.systemOneKey } : {}),
      db,
      scripts: this.scripts,
      events: this.events,
      generations: this.generations,
      machines: this.machines,
      memory: this.memory,
      completion: this.completion,
      files: this.files,
      harness: this.harness,
      coding: this.coding,
      workspace: this.workspace,
      toolCalls: this.toolCalls,
      secrets: this.secrets,
      starter: this,
      wakes: this.runWakes,
    });
  }

  isGenerating(runId: string): boolean {
    return this.generations.isGenerating(runId);
  }

  get lockGeneration(): number {
    return this.generations.lockGeneration;
  }

  async deliverGroupRun(delivery: GroupDelivery): Promise<void> {
    await this.runs.deliverGroupRun(delivery);
  }

  async close(): Promise<void> {
    for (const stop of this.accessWatches.values()) stop();
    this.accessWatches.clear();
    const scheduler = this.runs.stopScheduler();
    this.runtimes.cancelTimers();
    await scheduler;
    await this.groupChat.stopDispatchers();
    const runIds = this.generations.runIds();
    for (const runId of runIds) {
      this.generations.cancelEvent(runId)?.set();
      logOperationFailure(await this.interruptCommand(runId));
    }
    const tasks = runIds.flatMap((runId) => {
      const task = this.generations.task(runId);
      return task ? [task] : [];
    });
    if (tasks.length) {
      const abortWait = new AbortController();
      await Promise.race([
        Promise.allSettled(tasks),
        sleep(generationLive.shutdownTimeoutMs, abortWait.signal),
      ]);
      abortWait.abort();
    }
  }

  /**
   * Interrupts the command the run waits on in its sandbox, when there is one; returns the
   * failure of an interrupt that did not go through.
   */
  private async interruptCommand(runId: string): Promise<OperationFailure | null> {
    const command = this.generations.command(runId);
    if (command === null) {
      return null;
    }
    try {
      await command[0].commands.interrupt?.(command[1]);
      return null;
    } catch (error) {
      return {
        message: "command.interrupt failed",
        fields: { run_id: runId, agent_id: this.generations.agentOf(runId), operation: "command.interrupt" },
        error,
      };
    }
  }

  isDeletingGuild(guildId: string): boolean {
    return this.generations.isDeletingGuild(guildId);
  }

  isAgentBusy(agentId: string): boolean {
    return this.generations.isAgentBusy(agentId);
  }

  async canTakeGroupDelivery(agentId: string): Promise<boolean> {
    return this.generations.hasAvailableInstance(agentId);
  }

  async cancelRun(runId: string): Promise<void> {
    try {
      await this.cancel(runId);
    } catch (error) {
      // The run is not created yet, or ended before the cancel reached it.
      if (!(error instanceof RunRequestError)) {
        throw error;
      }
    }
  }

  async cancelAgentRuns(agentId: string): Promise<void> {
    for (const runId of this.generations.runIdsOf(agentId)) {
      try {
        await this.cancel(runId);
      } catch (error) {
        // The run ended before the cancel reached it.
        if (!(error instanceof RunRequestError)) {
          throw error;
        }
      }
    }
  }

  async waitForLockRelease(seen: number): Promise<void> {
    return this.generations.waitForLockRelease(seen);
  }

  async waitForSlotRelease(seen: number): Promise<void> {
    return this.admission.waitForSlotRelease(seen);
  }

  /**
   * Deletes the agent once its runs stop and its machine lets it go: its deletion is recorded
   * first, so it takes no work from then on and boot finishes it when the process stops midway;
   * then every instance stops and its home goes; then its notes and its row. A stop that does
   * not go through, or a home that is not removed, is 503, the agent left deleting with its
   * rows: a repeat or the next boot retries the deletion, and nothing else does.
   */
  async deleteAgent(agentId: string): Promise<void> {
    const agent = await this.db.getAgent(agentId);
    if (agent === null) {
      throw new RunRequestError(404, "agent not found");
    }
    const unlock = await this.generations.lockLifecycle(agentId, "exclusive");
    try {
      this.generations.holdAgent(agentId);
      try {
        await this.db.markAgentDeleting(agentId);
        const failure = await this.machines.removeAgent(agent);
        if (failure !== null) {
          logOperationFailure(failure);
          throw new RunRequestError(
            503,
            `could not finish deleting the agent (${failure.message}); deletion will retry on a repeat or at the next startup`,
          );
        }
        await this.notes.deleteAgent(agent.org_slug, agent.guild_name, agent.name);
        const asked = await this.db.listAgentOpenRequests(agentId);
        await this.db.deleteAgent(agentId);
        // Deleting the agent withdrew its open requests.
        for (const request of asked) {
          await this.requests.published({ guild_id: agent.guild_id, id: request.id });
        }
        // The guild's objectives lost the agent, and those that waited on its requests wait no more.
        await this.groupChat.publish(agent.guild_id, "guild.objectives.changed", {});
      } finally {
        this.generations.releaseAgent(agentId);
      }
    } finally {
      unlock();
    }
  }

  /** At boot, finishes each instance's add or removal and each agent deletion the process stopped in the middle of. */
  async resumeLifecycle(): Promise<void> {
    await this.instances.resumeAll();
    for (const agentId of await this.db.listDeletingAgents()) {
      logOperationFailure(await this.resumeDeletion(agentId));
    }
  }

  /** Finishes one recorded deletion, unless the host of the agent's homes was not read; returns the failure that stopped it. */
  private async resumeDeletion(agentId: string): Promise<OperationFailure | null> {
    try {
      const agent = await this.db.getAgent(agentId);
      if (agent !== null && this.runtimes.isUnread(agent.home_machine_id)) {
        throw new SandboxError("the host of the agent's homes could not be read");
      }
      await this.deleteAgent(agentId);
      return null;
    } catch (error) {
      return { message: "agent deletion resume failed", fields: { agent_id: agentId, operation: "agent.delete" }, error };
    }
  }

  /**
   * Deletes the guild with its agents once their runs stop and their instances stop. Every
   * agent stops before any home goes; a stop that does not go through is 503, every home and row
   * of the guild kept. A home that is not removed is 503 too: the homes removed before it
   * stay removed, and every row and note is kept. No pending deletion is recorded, so only an
   * explicit retry finishes it; removing a missing home is a no-op.
   */
  async deleteGuild(guildId: string): Promise<void> {
    const guild = await this.db.getGuild(guildId);
    if (guild === null) {
      throw new RunRequestError(404, "guild not found");
    }
    if (this.generations.isDeletingGuild(guildId)) {
      throw new RunRequestError(409, "guild is already being deleted");
    }
    if (this.groupChat.isDispatching(guildId)) {
      throw new RunRequestError(409, "guild group chat is delivering");
    }
    const agentIds = (await this.db.listAgents(guildId)).map((row) => row.id);
    const unlocks: Array<() => void> = [];
    for (const agentId of [...agentIds].sort()) {
      unlocks.push(await this.generations.lockLifecycle(agentId, "exclusive"));
    }
    try {
      this.generations.holdGuild(guildId, agentIds);
    } catch (error) {
      unlocks.forEach((unlock) => unlock());
      throw error;
    }
    try {
      const agents = (await Promise.all(agentIds.map((agentId) => this.db.getAgent(agentId)))).filter(
        (agent) => agent !== null,
      );
      // Every agent stops before any home goes, so a failed stop leaves the whole guild as it was.
      let failure: OperationFailure | null = null;
      for (const agent of agents) {
        const stopped = await this.machines.stopAgent(agent);
        logOperationFailure(stopped);
        failure ??= stopped;
      }
      if (failure !== null) {
        throw new RunRequestError(
          503,
          `could not stop an agent (${failure.message}); the guild was not deleted: retry the deletion`,
        );
      }
      for (const agent of agents) {
        const removed = await this.machines.removeAgentHomes(agent);
        if (removed !== null) {
          logOperationFailure(removed);
          throw new RunRequestError(
            503,
            "could not remove an agent's home; the guild was not deleted, and homes already removed stay gone: retry the deletion",
          );
        }
      }
      await this.notes.deleteGuild(guild.org_slug, guild.name);
      await this.db.deleteGuild(guildId);
    } finally {
      this.generations.releaseGuild(guildId, agentIds);
      unlocks.forEach((unlock) => unlock());
    }
  }

  async resumeRun(runId: string): Promise<RunDetailView> {
    const run = await this.db.getRun(runId);
    if (run === null) {
      throw new RunRequestError(404, "run not found");
    }
    if (run.status === "active") {
      return this.runDetail(run);
    }
    if (run.status !== "completed") {
      throw new RunRequestError(409, "run cannot be resumed");
    }
    if (terminalCapOf(run) !== null) {
      throw new RunRequestError(409, "this run hit its tool or token cap; start a new run");
    }
    if ((await this.db.getAgent(run.agent_id)) === null) {
      throw new RunRequestError(404, "agent not found");
    }
    if (run.instance_id === null) {
      throw new RunRequestError(409, INSTANCE_REMOVED);
    }
    await this.db.reopenRun(runId, new Date());
    return this.currentRunView(runId);
  }

  /** Adds the operator's message to the run as its next generation, and generates it. */
  async addMessage(
    runId: string,
    content: string,
    attachments: AttachmentRef[] = [],
  ): Promise<RunDetailView> {
    const run = await this.runTakingMessages(runId);
    if (run.instance_id === null) {
      throw new RunRequestError(409, INSTANCE_REMOVED);
    }
    try {
      await this.beginGeneration(runId, run.agent_id, run.instance_id);
    } catch (error) {
      if (isAdmissionRefusal(error)) {
        throw new RunRequestError(409, error.message);
      }
      throw error;
    }
    let generation: number;
    try {
      generation = await this.insertOperatorMessage(run, content, attachments);
    } catch (error) {
      this.endGeneration(runId);
      throw error;
    }
    this.generateInBackground(runId, generation);
    return this.currentRunView(runId);
  }

  /** The run, refused unless it takes an operator's message: active, and direct or resumed. */
  private async runTakingMessages(runId: string): Promise<RunRow> {
    const run = await this.db.getRun(runId);
    if (run === null) {
      throw new RunRequestError(404, "run not found");
    }
    if (!runTakesMessages(run)) {
      throw new RunRequestError(409, `${run.kind}-triggered runs do not accept later messages`);
    }
    if (run.status !== "active") {
      throw new RunRequestError(409, "this run has ended; resume it to continue");
    }
    return run;
  }

  /** Inserts the operator's message as the run's next generation, with the run's secrets synced; returns its number. */
  private async insertOperatorMessage(run: RunRow, content: string, attachments: AttachmentRef[]): Promise<number> {
    const now = new Date();
    const generation = await this.db.nextGeneration(run.id);
    const agent = await this.db.getAgent(run.agent_id, run.instance_id);
    const seq = await this.db.nextSeq(run.id);
    if (agent !== null) {
      await this.secrets.sync(agent);
    }
    await this.db.insertMessage(
      {
        runId: run.id,
        seq,
        payload: { role: "user", content },
        metadata: { generation, source: "ui", ...(attachments.length ? { attachments } : {}) },
      },
      now,
    );
    return generation;
  }

  async cancel(runId: string): Promise<RunDetailView | null> {
    const run = await this.db.getRun(runId);
    if (run === null) {
      throw new RunRequestError(404, "run not found");
    }
    if (run.status !== "active") {
      throw new RunRequestError(409, "run is not active");
    }
    if (!this.generations.isGenerating(runId)) {
      return null;
    }
    this.generations.cancelEvent(runId)?.set();
    logOperationFailure(await this.interruptCommand(runId));
    const task = this.generations.task(runId);
    if (task) {
      const abortWait = new AbortController();
      await Promise.race([task, sleep(generationLive.cancelGraceMs, abortWait.signal)]);
      abortWait.abort();
      await task;
    }
    const row = await this.db.getRun(runId);
    return row ? this.runDetail(row) : null;
  }

  /** Cancels the run's pending wake-up as the operator; 404 when it has none. */
  async cancelWake(runId: string): Promise<void> {
    if ((await this.wakes.cancel(runId, "operator")) === null) {
      throw new RunRequestError(404, "no pending wake-up");
    }
  }

  /**
   * One look at the instances' containers, every minute: settled against their rows, checked for
   * processes ended for memory, then stopped where they are not to be used again.
   */
  async inspectInstances(): Promise<void> {
    await this.runtimes.reconcile();
    await this.memory.checkRunning();
    await this.runtimes.stopAllOutdated();
  }

  /** Settles what the process before left: the instances' containers, unfinished lifecycle work, then the runs. */
  async reconcile(): Promise<void> {
    await this.runtimes.reconcile();
    await this.resumeLifecycle();
    const now = new Date();
    for (const run of await this.db.listActiveRuns()) {
      await this.harness.endLostTurn(run);
      await this.toolCalls.resolveUnresolved(run.id, null);
      if (runTakesMessages(run)) {
        continue;
      }
      const entry = {
        at: now.toISOString(),
        generation: Math.max(1, (await this.db.nextGeneration(run.id)) - 1),
        operation: "generation.interrupted",
        error_type: "Interrupted",
        message: "orchestrator restarted",
      };
      await this.db.appendRunError(run.id, entry, now);
      if (run.kind === "group") {
        const through = run.group_chat_through_seq;
        await this.db.completeGroupDelivery(
          { id: run.id, agent_id: run.agent_id, group_chat_through_seq: through || 0 },
          now,
        );
      } else {
        await this.db.completeRun(run.id, now);
      }
    }
    await this.groupChat.resumeAll();
  }

  async listRunViews(agentId: string): Promise<RunView[]> {
    return (await this.db.listRuns(agentId)).map((item) => this.runView(item));
  }

  /** The agent's runs as `listRunViews` lists them, without their config snapshots. */
  async listRunSummaryViews(agentId: string): Promise<RunSummaryView[]> {
    const rows = await this.db.listRunSummaries(agentId);
    return rows.map((row) => runSummaryItem(row, this.isGenerating(row.id)));
  }

  runView(row: RunRow): RunView {
    return runItem(row, this.isGenerating(row.id));
  }

  /** The run's view with its pending wake-up. */
  async runDetail(row: RunRow): Promise<RunDetailView> {
    const pending = await this.db.getPendingRunWake(row.id);
    return { ...this.runView(row), pending_wake: pending === null ? null : pendingWakeItem(pending) };
  }

  private async currentRunView(runId: string): Promise<RunDetailView> {
    const row = await this.db.getRun(runId);
    if (row === null) {
      throw new RunRequestError(404, "run not found");
    }
    return this.runDetail(row);
  }

  /** Admits a generation of the run on its agent; its instance stops counting down to its idle stop. */
  async beginGeneration(runId: string, agentId: string, instanceId?: string, scheduleId?: string): Promise<void> {
    await this.generations.start(runId, agentId, instanceId, scheduleId ?? null);
    this.watchGeneration(runId);
  }

  /** Begins the generation of a revalidated claim's run; its instance stops counting down to its idle stop. */
  beginClaimed(claim: Claim): void {
    this.generations.begin(claim);
    this.watchGeneration(claim.runId);
  }

  /** Watches a begun generation's access, and keeps the instance it generates on from its idle stop. */
  private watchGeneration(runId: string): void {
    const orgId = this.generations.orgOf(runId);
    if (orgId && this.policy !== OPEN_POLICY) {
      this.accessWatches.set(runId, watchExecution(this.policy, orgId, () => {
        this.generations.cancelEvent(runId)?.set();
        void this.interruptCommand(runId).then(logOperationFailure);
      }));
    }
    const instanceId = this.generations.instanceOf(runId);
    if (instanceId !== null) {
      this.runtimes.idle.cancel(instanceId);
    }
  }

  /**
   * Ends the run's generation. The instance it ran on stops when a change meanwhile no longer
   * fits its container, and otherwise counts down to its idle stop.
   */
  endGeneration(runId: string): void {
    this.accessWatches.get(runId)?.();
    this.accessWatches.delete(runId);
    const ended = this.generations.end(runId);
    if (ended !== null) {
      this.machines.releaseInstance(ended);
    }
  }

  /** Generates the run without waiting for it; a failure the generation does not record is logged. */
  generateInBackground = (runId: string, generation: number): void => {
    this.generations.setTask(
      runId,
      this.generator.generate(runId, generation).catch((error) => {
        writeLog(
          "error",
          errorMessage(error),
          { run_id: runId, operation: "generation", error_type: errorName(error) },
          error,
        );
      }),
    );
  };

}

/** The generation loop of the runs on `db`, run with `services` and `timings`. */
export function generationLoop(
  db: Queryable,
  services: GenerationLoopServices,
  timings: GenerationLoopTimings = LOOP_TIMINGS,
): GenerationLoop {
  const groupRouter = services.groupRouter ?? defaultGroupRouter(services.credentials?.systemOneKey);
  // The chat is called after the loop below is built, and asks it whether a guild is being deleted.
  const groupChat = guildGroupChat(db, {
    is_deleting: (guildId) => loop.isDeletingGuild(guildId),
    router: groupRouter,
  });
  const requests = operatorRequests(db, groupChat);
  const objectives = guildObjectives(db, groupChat);
  const database = generationDatabase(db);
  const events = new RunEventBus(database);
  const issues = guildIssues(db);
  const schedules = agentSchedules(db);
  const scripts = agentScripts(db);
  const artifacts = services.artifacts ? generationArtifacts(services.artifacts) : null;
  const credentials = services.credentials ?? coreModelCredentials(db);
  const wakes = agentWakes(db, events);
  const tools = toolServices(db, {
    notes: services.notes,
    artifacts,
    files: services.files ?? null,
    group_chat: groupChat,
    requests,
    issues,
    objectives: runObjectives(db, objectives),
    schedules,
    scripts,
    events,
    browse: browseService(db, credentials, events),
    images: imageService(db, credentials),
    videos: videoService(db, credentials),
    wakes,
  });
  const loop = new GenerationLoop(
    {
      ...services,
      db: database,
      artifacts,
      credentials,
      groupChat,
      requests,
      objectives,
      groupRouter,
      issues,
      schedules,
      scripts,
      events,
      tools,
      wakes,
    },
    timings,
  );
  return loop;
}
