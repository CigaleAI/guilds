import { isOptimizedBrowserOn } from "../agents/config.js";
import { resolveSharedImages } from "./shared-images.js";
import type { ArtifactFiles } from "../artifacts/files.js";
import { modelAcceptsAttachments } from "../llm/catalog.js";
import { agentActor } from "../artifacts/actors.js";
import { getAgent, type AgentRow } from "../db/agents.js";
import { listBindingsCovering } from "../db/bindings.js";
import { getOrgToolResultMaxBytes, listToolResultLimits } from "../db/tool-result-limits.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import { completeRun, getRun, listMessages, mergeRunMetadata, type MessageRow, type RunRow } from "../db/runs.js";
import { agentHome } from "../lib/agent-file.js";
import { isInstanceId } from "../lib/instance-ids.js";
import { isJsonObject } from "../lib/json.js";
import { INPUT_TOKEN_LIMIT_MESSAGE } from "../llm/tokens.js";
import { writeLog } from "../observability/log.js";
import { agentSandbox, applyRunScripts, seatEnvironment } from "../sandbox/index.js";
import { INSTANCE_PORTS } from "../sandbox/ports.js";
import type { SandboxHandle } from "../sandbox/sdk.js";
import type { Scripts } from "../scripts/catalog.js";
import {
  DEFAULT_TOOL_RESULT_MAX_BYTES,
  modelSourceOf,
  type RunConfigSnapshot,
  type RunScriptSnapshot,
  type ToolCall,
} from "../db/schema/index.js";
import { harnessMissingError } from "../toolbox/harness-setup.js";
import { createToolRun, type ToolHooks, type ToolRun } from "../toolbox/index.js";
import type { ToolResultCaps } from "../toolbox/result-caps.js";
import { isText } from "../toolbox/schema.js";
import { dynamicScriptTools, liveExtraForAgent } from "../toolbox/script.js";
import type { ActiveGenerations } from "./active-generations.js";
import { terminalCapOf } from "./caps.js";
import {
  agentRepositoriesProblem,
  codingRepositoriesDatabase,
  loadAgentRepositories,
  type CodingRepositoriesDatabase,
} from "../coding/agent-repositories.js";
import type { CodingRuns } from "./coding.js";
import { completionRequest, historyTokens, type KeyRunConfigSnapshot, type ModelCompletion } from "./completion.js";
import {
  GenerationBlocked,
  GenerationCancelled,
  logOperationFailure,
  RunLimitError,
  STEP_LIMIT_MESSAGE,
  TOOL_CALL_LIMIT_MESSAGE,
  type OperationFailure,
} from "./errors.js";
import type { RunEventBus, RunGeneration } from "./events.js";
import type { HarnessLoop, SubscriptionGeneration } from "./harness-loop.js";
import { completeIfActive, completesAfter, runStanding } from "./lifecycle.js";
import { agentSeat, type AgentMachines } from "./machines.js";
import type { MemoryPressure } from "./memory-pressure.js";
import {
  liveOfferedNames,
  mcpIndex,
  offeredToolSettings,
  snapshotOfferedNames,
  toolSchemaName,
  withFirstClassScriptTools,
  type ConnectionTarget,
  type ToolBindingScope,
} from "./offered-tools.js";
import { generationResultCaps, type OrgToolResultLimits } from "./result-caps.js";
import type { GenerationSecrets, RunSecrets } from "./run-secrets.js";
import type { GenerationStarter } from "./runs.js";
import { guildsToolCalls, toolCallsOf, type GenerationTools, type ToolCalls } from "./tool-calls.js";
import type { RunWakes } from "./wakes.js";
import type { WorkspaceLimits } from "./workspace.js";

const SCHEDULE_WAKE_PREFIX = "Schedule wake-up: ";

/** A generation of a run on a model on a key, as it started, which the model loop runs. */
export type KeyGeneration = RunGeneration & { run: RunRow; agent: AgentRow; source: "key"; snapshot: KeyRunConfigSnapshot };

/** A generation under way: its run and agent as it started, and the snapshot of its model source it runs with. */
export type Generation = KeyGeneration | SubscriptionGeneration;

/** The containers a generation runs in: its machine's, and the agent's on it with the run's environment. */
type RunSandboxes = { machine: SandboxHandle; agent: SandboxHandle };

/**
 * What a generation offers the model: the tool names, the scripts its snapshot pins, its connection
 * tools, and the caps their results are cut at.
 */
type ToolOffer = {
  names: Set<string>;
  scripts: RunScriptSnapshot[];
  connections: Map<string, ConnectionTarget>;
  resultCaps: ToolResultCaps;
};

/** The instruction the run's schedule wake-up message carries; empty when it carries none. */
function scheduleInstructionOf(rows: MessageRow[]): string {
  const raw = rows.find((row) => row.metadata.source === "schedule")?.payload.content;
  if (raw === undefined || !raw.startsWith(SCHEDULE_WAKE_PREFIX)) {
    return "";
  }
  const text = raw.slice(SCHEDULE_WAKE_PREFIX.length);
  try {
    const info: unknown = JSON.parse(text);
    return isJsonObject(info) && isText(info.instruction) ? info.instruction : "";
  } catch {
    return text;
  }
}

/** The names the group message that woke the run tags. */
function groupTagsOf(rows: MessageRow[]): string[] {
  const tagged = rows.find((row) => row.metadata.source === "group_chat")?.metadata.tagged ?? [];
  return tagged.filter((item) => item);
}

/** The db/ functions a generation reads its run and keeps its progress through. */
export type RunGeneratorDatabase = CodingRepositoriesDatabase & {
  listBindingsCovering: BoundQuery<typeof listBindingsCovering>;
  getOrgToolResultMaxBytes: BoundQuery<typeof getOrgToolResultMaxBytes>;
  listToolResultLimits: BoundQuery<typeof listToolResultLimits>;
  getRun: BoundQuery<typeof getRun>;
  getAgent: BoundQuery<typeof getAgent>;
  listMessages: BoundQuery<typeof listMessages>;
  completeRun: BoundQuery<typeof completeRun>;
  mergeRunMetadata: BoundQuery<typeof mergeRunMetadata>;
};

/** The db/ functions a generation reads its run and keeps its progress through, on `db`. */
export function runGeneratorDatabase(db: Queryable): RunGeneratorDatabase {
  return {
    listBindingsCovering: bindQuery(db, listBindingsCovering),
    getOrgToolResultMaxBytes: bindQuery(db, getOrgToolResultMaxBytes),
    listToolResultLimits: bindQuery(db, listToolResultLimits),
    ...codingRepositoriesDatabase(db),
    getRun: bindQuery(db, getRun),
    getAgent: bindQuery(db, getAgent),
    listMessages: bindQuery(db, listMessages),
    completeRun: bindQuery(db, completeRun),
    mergeRunMetadata: bindQuery(db, mergeRunMetadata),
  };
}

/** What a memory write in this run names as its source: the run, and what woke it. */
async function memoryReplacedBy(db: Pick<RunGeneratorDatabase, "listMessages">, run: RunRow): Promise<string> {
  if (run.kind === "direct") {
    return `run ${run.id} (direct)`;
  }
  const rows = await db.listMessages(run.id);
  if (run.kind === "schedule") {
    return `run ${run.id} (schedule wake-up: "${scheduleInstructionOf(rows)}")`;
  }
  const tags = groupTagsOf(rows);
  return tags.length
    ? `run ${run.id} (group delivery: ${tags.map((name) => `@${name}`).join(", ")})`
    : `run ${run.id} (group delivery)`;
}

/** What generations run with, built once by the loop. */
export type RunGeneratorServices = {
  systemOneKey?: (orgId: string) => Promise<string | undefined>;
  db: RunGeneratorDatabase;
  scripts: Scripts;
  events: RunEventBus;
  generations: ActiveGenerations;
  machines: AgentMachines;
  memory: Pick<MemoryPressure, "followTurn" | "check">;
  completion: ModelCompletion;
  files: ArtifactFiles | null;
  harness: HarnessLoop;
  coding: CodingRuns;
  workspace: WorkspaceLimits;
  toolCalls: ToolCalls;
  secrets: RunSecrets;
  starter: Pick<GenerationStarter, "endGeneration">;
  wakes: Pick<RunWakes, "cancelForCap">;
};

/**
 * Generates runs: the agent's home, secrets, container, and tools set up, then, on a model on a
 * key, model steps and their tool calls until the model stops, a limit or failure ends the
 * generation, or a cancel stops it; on a subscription, one turn of the agent's harness.
 */
export class RunGenerator {
  constructor(private readonly services: RunGeneratorServices) {}

  /** Generates the run, and frees its agent once the generation ends. */
  async generate(runId: string, generation: number): Promise<void> {
    const turn: RunGeneration = { runId, generation, log: { run_id: runId } };
    let cancelled = false;
    let ended: RunRow | null = null;
    try {
      cancelled = await this.generateUntilStopped(turn);
    } finally {
      try {
        ended = await this.finish(turn, cancelled);
      } finally {
        this.services.starter.endGeneration(turn.runId);
        await this.publishFinished(turn, ended);
      }
    }
  }

  /** What a cancelled generation leaves: each of its calls without a result resolved, and the cancel recorded. */
  recordCancel = async (turn: RunGeneration): Promise<void> => {
    await this.services.toolCalls.resolveUnresolved(turn.runId, turn.generation);
    await this.services.events.recordError(turn, "generation.cancelled", new GenerationCancelled());
  };

  /** Runs the generation; true when a cancel stopped it. Any other failure is recorded on the run. */
  private async generateUntilStopped(turn: RunGeneration): Promise<boolean> {
    const { events } = this.services;
    try {
      await events.publish(turn.runId, "generation.started", { generation: turn.generation });
      const started = await this.startedGeneration(turn);
      if (started !== null) {
        await this.runGeneration(started);
      }
      return false;
    } catch (error) {
      if (error instanceof GenerationCancelled) {
        return true;
      }
      await events.recordError(turn, "generation", error);
      return false;
    }
  }

  /**
   * The generation with its run and agent, and its log fields naming them; null when either is
   * gone, or when its model source cannot run it.
   */
  private async startedGeneration(turn: RunGeneration): Promise<Generation | null> {
    const { db, events } = this.services;
    const run = await db.getRun(turn.runId);
    if (run === null) {
      return null;
    }
    const agent = await db.getAgent(run.agent_id, run.instance_id);
    if (agent === null) {
      await events.recordError(turn, "generation", new Error("agent not found"));
      return null;
    }
    turn.log = { run_id: turn.runId, agent_id: agent.id, guild_id: agent.guild_id };
    return this.generationOf(turn, run, agent);
  }

  /**
   * The generation on the model source its snapshot states: the model on a key, or the harness of
   * a subscription; null when a subscription names no harness, and the run says why.
   */
  private async generationOf(turn: RunGeneration, run: RunRow, agent: AgentRow): Promise<Generation | null> {
    const snapshot = run.config_snapshot;
    const source = modelSourceOf(snapshot);
    if (source.kind === "key") {
      return { ...turn, run, agent, source: "key", snapshot: { ...snapshot, model: source.model } };
    }
    const harness = snapshot.harness;
    if (harness === null) {
      const missing = harnessMissingError();
      await this.services.events.recordError(turn, missing.code, missing);
      return null;
    }
    return { ...turn, run, agent, source: "subscription", snapshot: { ...snapshot, model: null, harness } };
  }

  /**
   * Settles a cancel, shows the processes of the instance ended for memory, cancels the pending
   * wake-up of a run that ended on a terminal cap, and completes a run that completes after this
   * generation. Returns the run as the generation left it; null when the run is gone.
   */
  private async finish(turn: RunGeneration, cancelled: boolean): Promise<RunRow | null> {
    const { db, generations, memory, wakes } = this.services;
    if (cancelled) {
      logOperationFailure(await this.settleCancel(turn));
    }
    const instanceId = generations.instanceOf(turn.runId);
    if (instanceId !== null && isInstanceId(instanceId)) {
      logOperationFailure(await memory.check(instanceId), "warn");
    }
    const finished = await db.getRun(turn.runId);
    if (finished === null) {
      return null;
    }
    const cap = terminalCapOf(finished);
    if (cap !== null) {
      await wakes.cancelForCap(turn, cap);
    }
    if (!completesAfter(finished, turn.generation)) {
      return finished;
    }
    await db.completeRun(turn.runId, new Date());
    return db.getRun(turn.runId);
  }

  /**
   * Records the cancel once, however many times it is settled; returns the failure of a
   * settlement that did not go through, after which the generation still finishes.
   */
  private async settleCancel(turn: RunGeneration): Promise<OperationFailure | null> {
    try {
      await this.services.generations.settlement(turn.runId, () => this.recordCancel(turn));
      return null;
    } catch (error) {
      return {
        message: "cancel settlement failed",
        fields: { ...turn.log, operation: "generation.cancelled" },
        error,
      };
    }
  }

  /**
   * Tells the run's subscribers the generation finished, with where the run it left stands. The
   * run is read again when finishing it did not get as far as returning it; nothing is published
   * when the run is gone.
   */
  private async publishFinished(turn: RunGeneration, ended: RunRow | null): Promise<void> {
    const run = ended ?? (await this.services.db.getRun(turn.runId));
    if (run === null) {
      return;
    }
    const standing = runStanding(run, this.services.generations.isGenerating(turn.runId));
    await this.services.events.publish(turn.runId, "generation.finished", { generation: turn.generation, standing });
  }

  /**
   * Sets the generation up and runs it, in model steps on a key or in a turn of the harness on a
   * subscription; afterwards a subscription turn's end in its repositories is kept, the tokens of
   * the repositories the generation placed are emptied, and the workspace sizes are kept.
   */
  private async runGeneration(gen: Generation): Promise<void> {
    const { coding, workspace, generations, harness } = this.services;
    const ready = await this.setUp(gen);
    if (ready === null) {
      return;
    }
    try {
      const { files, db } = this.services;
      const { artifact_actor: actor, offered_tools: offered } = ready.tools.run;
      if (files && actor && offered?.has("file_fetch") &&
          (gen.source === "subscription" || modelAcceptsAttachments(gen.snapshot.model))) {
        gen.sharedImages = await resolveSharedImages(files, actor, await db.listMessages(gen.runId));
      }
      if (gen.source === "key") {
        logOperationFailure(
          await this.services.completion.placeRunAttachments(gen, gen.agent, ready.tools.run.workspace_dir),
          "warn",
        );
        await this.runSteps(gen, ready.tools);
      } else {
        await harness.runTurn(gen, ready.tools);
      }
    } finally {
      logOperationFailure(
        await this.services.completion.removeRunAttachments(gen, gen.agent, ready.tools.run.workspace_dir),
        "warn",
      );
      if (gen.source === "subscription") {
        await coding.endTurnInRepositories(gen, ready.sandbox, ready.tools.run.code_repositories);
      }
      await coding.releaseRepositories(gen.agent, ready.sandbox, ready.tools.run.code_repositories);
      if (!generations.isCancelled(gen.runId)) {
        logOperationFailure(await workspace.recordSize(gen.runId, gen.agent, ready.sandbox), "warn");
      }
    }
  }

  /**
   * What the generation's first step needs: its tools, and its instance's container, where
   * platform work runs with the agent's home and ports and none of its secrets. Null when part
   * of it failed, and the run says why.
   */
  private async setUp(gen: Generation): Promise<{ tools: GenerationTools; sandbox: SandboxHandle } | null> {
    if (!(await this.isStartable(gen)) || !(await this.prepareHome(gen))) {
      return null;
    }
    const secrets = await this.resolveSecrets(gen);
    if (secrets === null) {
      return null;
    }
    const sandboxes = await this.runSandboxes(gen, secrets.env);
    if (sandboxes === null) {
      return null;
    }
    const tools = await this.generationTools(gen, sandboxes, secrets);
    return (await this.isReady(gen, sandboxes.machine, tools)) ? { tools, sandbox: sandboxes.machine } : null;
  }

  /** A run whose agent picks repositories starts only when the agent can use each of them. */
  private async isStartable(gen: Generation): Promise<boolean> {
    return gen.agent.config.repositories.length === 0 || this.canUseItsRepositories(gen);
  }

  /** Whether the agent can use each repository it picks; the run says why not. */
  private async canUseItsRepositories(gen: Generation): Promise<boolean> {
    const { db, events } = this.services;
    const problem = agentRepositoriesProblem(await loadAgentRepositories(db, gen.agent));
    if (problem !== null) {
      await events.recordError(gen, problem.code, problem);
      return false;
    }
    return true;
  }

  /** The home of the run's instance on its host, created when it is missing; the run keeps the host it ran on. */
  private async prepareHome(gen: Generation): Promise<boolean> {
    const { db, events, machines } = this.services;
    try {
      const workspace = await machines.workspace(gen.agent.home_machine_id);
      await workspace.prepare(gen.agent.instance_id, gen.snapshot.browser);
      if (machines.sandboxes.workspace || machines.sandboxes.machineHost) {
        gen.log.host_id = workspace.identity.hostId;
        await db.mergeRunMetadata(gen.runId, { host_id: workspace.identity.hostId }, new Date());
      }
      return true;
    } catch (error) {
      await events.recordError(gen, "workspace.create", error);
      return false;
    }
  }

  private async resolveSecrets(gen: Generation): Promise<GenerationSecrets | null> {
    try {
      return await this.services.secrets.resolve(gen.agent, gen.snapshot);
    } catch (error) {
      await this.services.events.recordError(gen, "secrets.resolve", error);
      return null;
    }
  }

  /**
   * The instance's container, and the agent's view of it with the run's environment. An agent with
   * scripting gets its pinned scripts in place; `scripts/` in the home of one without is left as it is.
   */
  private async runSandboxes(gen: Generation, env: Record<string, string>): Promise<RunSandboxes | null> {
    const { scripts, machines, memory, events } = this.services;
    try {
      const machine = await machines.sandboxForGeneration(gen.agent);
      await memory.followTurn(gen.agent.instance_id, gen);
      const seat = agentSeat(gen.agent);
      const home = agentHome(seat.instanceId);
      const agent = agentSandbox(machine, home, { ...env, ...seatEnvironment(seat) });
      if (gen.agent.config.scripting) {
        const pinned = gen.snapshot.scripts ?? (await scripts.snapshot(gen.agent.id));
        const live = await scripts.listForAgent(gen.agent.id);
        await applyRunScripts(agent, home, pinned, liveExtraForAgent(pinned, live));
      }
      return { machine, agent };
    } catch (error) {
      await events.recordError(gen, "sandbox.ensure", error);
      return null;
    }
  }

  /**
   * Whether the generation may take its first step: the workspace has room, the repositories its
   * agent picks are placed, and on a subscription the harness is ready first.
   */
  private async isReady(gen: Generation, sandbox: SandboxHandle, tools: GenerationTools): Promise<boolean> {
    const { workspace, coding } = this.services;
    if (!(await workspace.hasRoom(gen, gen.agent, sandbox))) {
      return false;
    }
    if (gen.source === "key") {
      return coding.prepareRepositories(gen, gen.agent, sandbox, tools);
    }
    return (await coding.harnessReady(gen, tools.run)) && (await coding.prepareTurnRepositories(gen, sandbox, tools));
  }

  /**
   * The tools the generation calls: those its snapshot froze that the agent's live bindings and
   * settings still offer. A model calls them on a key; a subscription's harness calls them through
   * the orchestrator's MCP server.
   */
  private async generationTools(
    gen: Generation,
    sandboxes: RunSandboxes,
    secrets: GenerationSecrets,
  ): Promise<GenerationTools> {
    const frozen = gen.snapshot.tools;
    const offer: ToolOffer = {
      names: await this.offeredNames(gen, frozen),
      scripts: gen.snapshot.scripts ?? [],
      connections: mcpIndex(gen.snapshot.mcp),
      resultCaps: generationResultCaps(await this.toolResultLimits(gen.agent.org_id), gen.snapshot.mcp),
    };
    return {
      run: await this.toolRun(gen, sandboxes, secrets, offer),
      hooks: this.toolHooks(gen, sandboxes),
      schemas: withFirstClassScriptTools(
        frozen.filter((tool) => offer.names.has(toolSchemaName(tool))),
        offer.scripts,
        offer.names.has("script_run"),
      ),
      secrets: secrets.values,
      connections: offer.connections,
      maxToolCalls: gen.snapshot.max_tool_calls,
    };
  }

  /** The tool result limits the organisation holds now; the default alone for an agent in no organisation. */
  private async toolResultLimits(orgId: string | null): Promise<OrgToolResultLimits> {
    const { db } = this.services;
    if (!orgId) {
      return { organisation: DEFAULT_TOOL_RESULT_MAX_BYTES, entries: [] };
    }
    return {
      organisation: (await db.getOrgToolResultMaxBytes(orgId)) ?? DEFAULT_TOOL_RESULT_MAX_BYTES,
      entries: await db.listToolResultLimits(orgId),
    };
  }

  private async offeredNames(gen: Generation, frozen: RunConfigSnapshot["tools"]): Promise<Set<string>> {
    const { agent, run } = gen;
    const scope: ToolBindingScope = { orgId: agent.org_id || null, guildId: agent.guild_id, agentId: agent.id };
    const rows = await this.services.db.listBindingsCovering(scope);
    await this.warnBrowseKeyMissing(gen);
    return liveOfferedNames(snapshotOfferedNames(frozen), rows, scope, offeredToolSettings(agent.config, run.kind));
  }

  /**
   * Logs `browse.integration_off` once per run while the agent's config turns the agent-optimized
   * browser on and the System One key is not set, and records `browse_integration_off_at` on the
   * run's metadata so later generations of the run do not log it again.
   */
  private async warnBrowseKeyMissing(gen: Generation): Promise<void> {
    const { agent, run } = gen;
    if (agent.config.browser_optimized !== true) return;
    const key = await this.services.systemOneKey?.(agent.org_id ?? "");
    if (key === undefined ? isOptimizedBrowserOn(agent.config) : Boolean(key)) {
      return;
    }
    if (run.metadata.browse_integration_off_at) {
      return;
    }
    writeLog(
      "warn",
      "the agent-optimized browser is on but the System One key is not set: a new run offers the step-by-step browser tools, and a run that started with browse keeps it and its calls fail until the key is set",
      { run_id: gen.runId, agent_id: agent.id, operation: "browse.integration_off" },
    );
    const now = new Date();
    await this.services.db.mergeRunMetadata(gen.runId, { browse_integration_off_at: now.toISOString() }, now);
  }

  /** The generation's run record: whose run it is, where its commands run, and what it offers. */
  private async toolRun(
    gen: Generation,
    sandboxes: RunSandboxes,
    secrets: GenerationSecrets,
    offer: ToolOffer,
  ): Promise<ToolRun> {
    const { db, generations, machines } = this.services;
    const { runId, agent, snapshot } = gen;
    const seat = agentSeat(agent);
    return createToolRun({
      run_id: runId,
      agent_id: agent.id,
      guild_id: agent.guild_id,
      sandbox: sandboxes.agent,
      secrets: secrets.values,
      result_caps: offer.resultCaps,
      workspace_dir: await machines.agentWorkspace(agent),
      artifact_actor: agent.org_id
        ? agentActor({ orgId: agent.org_id, guildId: agent.guild_id, agentId: agent.id, agentName: agent.name, runId })
        : null,
      guild_name: agent.guild_name,
      agent_name: agent.name,
      org_slug: agent.org_slug,
      cancel_event: generations.cancelEvent(runId),
      instance_id: seat.instanceId,
      cdp_port: snapshot.browser ? INSTANCE_PORTS.cdp : null,
      run_kind: gen.run.kind,
      secret_names: secrets.refs.map((ref) => ref.name),
      memory_replaced_by: await memoryReplacedBy(db, gen.run),
      run_scripts: offer.scripts,
      max_scripts: agent.config.max_scripts,
      max_wake_ups: snapshot.max_wake_ups,
      dynamic_tools: offer.names.has("script_run") ? dynamicScriptTools(offer.scripts) : {},
      connection_tool_names: [...offer.connections.keys()],
      offered_tools: offer.names,
      harness: snapshot.harness,
      harness_model: snapshot.harness_model,
      harness_effort: snapshot.harness_effort,
      secret_aliases: snapshot.secret_aliases,
    });
  }

  /**
   * The hooks the generation's tools call, each bound to what its run record does not hold: the
   * agent's container to track a command in, its machine to start and reach Chrome on, and its
   * row to store a secret for.
   */
  private toolHooks(gen: Generation, sandboxes: RunSandboxes): ToolHooks {
    const { generations, machines, secrets } = this.services;
    const { runId, agent, snapshot } = gen;
    return {
      track_command: (executionId) => generations.trackCommand(runId, sandboxes.agent, executionId),
      ensure_browser: snapshot.browser ? () => machines.ensureRunBrowser(agent, sandboxes.machine) : null,
      cdp_target: snapshot.browser ? () => machines.sandboxes.cdpTarget(sandboxes.machine, agentSeat(agent)) : null,
      before_command: null,
      secret_store: secrets.secretStore(agent),
    };
  }

  /** Model steps until the model stops calling tools, or the step, tool-call, or input limit ends the run. */
  private async runSteps(gen: KeyGeneration, tools: GenerationTools): Promise<void> {
    const maxSteps = gen.snapshot.max_steps;
    for (let step = 0; step < maxSteps; step += 1) {
      if (this.services.generations.isCancelled(gen.runId)) {
        throw new GenerationCancelled();
      }
      if (await this.reachedToolLimit(gen, tools)) {
        return;
      }
      const calls = await this.stepOrStop(gen, tools);
      if (calls === null || !calls.length || (await this.reachedToolLimit(gen, tools))) {
        return;
      }
      if (step === maxSteps - 1) {
        await this.services.events.recordError(gen, "generation.max_steps", new Error(STEP_LIMIT_MESSAGE));
        return;
      }
    }
  }

  /** Whether the run has made its last tool call; a run that has completes with `generation.max_tool_calls`. */
  private async reachedToolLimit(gen: KeyGeneration, tools: GenerationTools): Promise<boolean> {
    const { db, events } = this.services;
    if (guildsToolCalls(await db.listMessages(gen.runId)) < tools.maxToolCalls) {
      return false;
    }
    await events.recordError(
      gen,
      "generation.max_tool_calls",
      new RunLimitError("generation.max_tool_calls", TOOL_CALL_LIMIT_MESSAGE),
    );
    await completeIfActive(db, gen.runId);
    return true;
  }

  /**
   * One model step with its tool calls; null when the step ended the generation: a blocking issue
   * the agent reported, a limit that completes the run, or a failed model call, and the run says
   * which.
   */
  private async stepOrStop(gen: KeyGeneration, tools: GenerationTools): Promise<ToolCall[] | null> {
    const { db, events, toolCalls } = this.services;
    try {
      return await this.modelStep(gen, tools);
    } catch (error) {
      if (error instanceof GenerationCancelled) {
        throw error;
      }
      if (error instanceof GenerationBlocked) {
        await toolCalls.resolveUnresolved(gen.runId, gen.generation);
        await events.recordError(gen, "generation.blocked", error);
        return null;
      }
      if (error instanceof RunLimitError) {
        await events.recordError(gen, error.operation, error);
        await completeIfActive(db, gen.runId);
        return null;
      }
      await events.recordError(gen, "llm.complete", error);
      return null;
    }
  }

  /** Calls the model with the run's history and runs the tool calls it makes; a history over the input limit ends the run. */
  private async modelStep(gen: KeyGeneration, tools: GenerationTools): Promise<ToolCall[]> {
    const { db, completion, events, toolCalls } = this.services;
    const maxInputTokens = gen.snapshot.max_input_tokens;
    const agent = await db.getAgent(gen.run.agent_id, gen.run.instance_id);
    const history = await completion.modelHistory(gen, agent, gen.snapshot, tools.schemas);
    const tokens = await historyTokens(gen.snapshot, history, tools.schemas, this.services.generations.cancelEvent(gen.runId));
    if (tokens > maxInputTokens) {
      throw new RunLimitError("generation.max_input_tokens", INPUT_TOKEN_LIMIT_MESSAGE);
    }
    const reply = await completion.complete(gen.runId, completionRequest(gen.snapshot, history.payloads, tools.schemas));
    await events.commitMessage(gen.runId, reply.payload, { generation: gen.generation, ...reply.metadata });
    const calls = toolCallsOf(reply.payload);
    if (calls.length) {
      await toolCalls.execute(gen, tools, calls);
    }
    return calls;
  }
}

