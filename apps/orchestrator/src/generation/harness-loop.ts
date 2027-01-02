import type { AttachmentService } from "../attachments/store.js";
import { HARNESS_INFO, HARNESS_TAKES_MAX_TURNS } from "../coding/harnesses.js";
import { getAgent, type AgentRow } from "../db/agents.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import {
  completeRun,
  getRun,
  listMessages,
  mergeRunMetadata,
  type ActiveRunRow,
  type RunRow,
} from "../db/runs.js";
import { retireRuntime } from "../db/runtimes.js";
import {
  modelSourceOf,
  type AssistantMessage,
  type Harness,
  type TokenUsage,
  type RunConfigSnapshot,
  type RunHarnessTurn,
  type ToolCall,
} from "../db/schema/index.js";
import type { InstanceId } from "../lib/instance-ids.js";
import { errorMessage, errorName, writeLog } from "../observability/log.js";
import { callSegment } from "../toolbox/code.js";
import {
  endHarnessTurn,
  HARNESS_POLL_FAILURES_MAX,
  harnessLogPath,
  launchHarness,
  opsRun,
  pause,
  pollHarness,
  stopHarness,
  stringOrNull,
  type HarnessMcpAccess,
  type HarnessPollResult,
  type HarnessStart,
  type Settled,
} from "../toolbox/harness-ops.js";
import { HelperRefusedError } from "../toolbox/errors.js";
import type { ToolRun } from "../toolbox/index.js";
import {
  GenerationBlocked,
  GenerationCancelled,
  HarnessTurnError,
  RunLimitError,
  STEP_LIMIT_MESSAGE,
  TOOL_CALL_LIMIT_MESSAGE,
} from "./errors.js";
import type { RunEventBus, RunGeneration } from "./events.js";
import { completeIfActive } from "./lifecycle.js";
import type { AgentMachines } from "./machines.js";
import {
  HARNESS_TURN_STEPS,
  harnessToolRecord,
  harnessTurnTokens,
  interruptedHarnessToolRecord,
  sessionTurnUsage,
  subscriptionUsageRecord,
  unreportedUsageRecord,
  type HarnessResultStep,
  type HarnessTurnReader,
  type HarnessTurnStep,
  type HarnessUsageRecord,
  type HarnessUsageStep,
} from "./harness-rows.js";
import {
  harnessTurnFailure,
  isCliKilled,
  outOfMemoryTurnFailure,
  unconnectedTurnFailure,
  type HarnessTurnEnding,
} from "./harness-ending.js";
import { harnessNeverConnected, type HarnessGrant, type HarnessMcpServer } from "./harness-mcp.js";
import { withSharedImages } from "./shared-images.js";
import { harnessTurnPrompt, placeAttachments, runAttachments } from "./harness-prompt.js";
import { memoryKillCause, type MemoryKill, type MemoryPressure } from "./memory-pressure.js";
import { pendingToolCalls, toolCallsOf, type GenerationTools } from "./tool-calls.js";
import { maintenanceRun } from "./maintenance.js";

/** How often a subscription agent's turn is polled, and how long its minutes are; tests shorten both. */
export const harnessTurnTiming = { pollMs: 1000, minuteMs: 60_000 };

/** A run's snapshot as the harness loop reads it: a subscription agent's, on the harness that runs its turns. */
export type HarnessRunConfigSnapshot = RunConfigSnapshot & { model: null; harness: Harness };

/** A generation of a subscription agent's run, as it started, which its harness runs. */
export type SubscriptionGeneration = RunGeneration & {
  run: RunRow;
  agent: AgentRow;
  source: "subscription";
  snapshot: HarnessRunConfigSnapshot;
};

/** The id that names a generation's turn: its state and log on the machine, and its checkpoints in the agent's repositories. */
export function harnessTurnCallId(gen: Pick<RunGeneration, "runId" | "generation">): string {
  return callSegment(`turn_${gen.generation}_${gen.runId}`);
}

/** A call of the harness's own tool whose result has not come yet, and when its row was kept. */
type PendingCall = { call: ToolCall; seen: number };

/** A subscription agent's turn on its harness: what it runs under, and what its polls have seen so far. */
type HarnessRunTurn = {
  harness: Harness;
  /** The run the harness ops run under. */
  ops: ToolRun;
  /** The turn's grant on the orchestrator's MCP server, where its harness calls its Guilds tools. */
  grant: HarnessGrant;
  /** The id that names the turn's state and log on the machine. */
  call_id: string;
  /** The generation the turn runs. */
  generation: number;
  /** The repository the CLI starts in: the agent's one repository, or null for its home when it has none or several. */
  repository: string | null;
  log_path: string;
  /** What reads the turn's log into its rows' steps, as its polls bring it. */
  read: HarnessTurnReader;
  deadline: number;
  session: string | null;
  offset: number;
  failures: number;
  pending: Map<string, PendingCall>;
  /**
   * The harness's latest message with no call of its own tools, kept back until its next event
   * says whether it is the turn's reply, which records the turn's usage.
   */
  held: AssistantMessage | null;
  /** The tokens of each model call the harness reported while the turn ran, by its id of the call. */
  model_calls: Map<string, TokenUsage>;
  /**
   * Where the turn's tokens stand: its CLI not started, so there are none; started, and not yet
   * reported for the whole turn; or recorded on its reply.
   */
  tokens: "not_started" | "unreported" | "recorded";
};

/**
 * What stopping a lost turn's harness found: whether nothing of the turn runs any more, the session
 * its result names, and the steps of its log, the last two null when unread.
 */
type LostHarness = { stopped: boolean; session: string | null; log: HarnessTurnStep[] | null };

/** How a subscription agent's turn's poll loop ends: as a harness's does, or stopped because the run's tool calls asked. */
type TurnSettled = Settled | "stopped";

/** The db/ functions a subscription agent's turns read the run, keep its session, complete it, and retire a container through. */
export type HarnessLoopDatabase = {
  getAgent: BoundQuery<typeof getAgent>;
  getRun: BoundQuery<typeof getRun>;
  completeRun: BoundQuery<typeof completeRun>;
  listMessages: BoundQuery<typeof listMessages>;
  mergeRunMetadata: BoundQuery<typeof mergeRunMetadata>;
  retireRuntime: BoundQuery<typeof retireRuntime>;
};

/** The db/ functions a subscription agent's turns read the run, keep its session, complete it, and retire a container through, on `db`. */
export function harnessLoopDatabase(db: Queryable): HarnessLoopDatabase {
  return {
    getAgent: bindQuery(db, getAgent),
    getRun: bindQuery(db, getRun),
    completeRun: bindQuery(db, completeRun),
    listMessages: bindQuery(db, listMessages),
    mergeRunMetadata: bindQuery(db, mergeRunMetadata),
    retireRuntime: bindQuery(db, retireRuntime),
  };
}

/**
 * What subscription agents' turns are run with, built once by the loop: the machines a lost turn
 * is stopped on, the MCP server each turn's harness calls its Guilds tools on, what tells a CLI
 * ended for memory, and the store the images attached to a turn's messages are read from; none on a
 * box that keeps no images.
 */
export type HarnessLoopServices = {
  db: HarnessLoopDatabase;
  events: RunEventBus;
  machines: AgentMachines;
  mcp: HarnessMcpServer;
  memory: Pick<MemoryPressure, "claimKill">;
  attachments: AttachmentService | null;
};

/**
 * The harness loop: each generation of a subscription agent's run is one turn of its harness's
 * CLI in the agent's sandbox, on the run's system prompt and the messages that opened it, in the
 * run's session, given the orchestrator's MCP server under the generation's token. The harness's
 * messages and its own tool calls are kept as the run's rows while the turn runs; the calls it
 * makes of its Guilds tools are kept by the server.
 */
export class HarnessLoop {
  constructor(private readonly services: HarnessLoopServices) {}

  /**
   * Runs the generation's turn on its harness until the CLI exits. A turn that does not start,
   * fails, is lost, stops answering, or runs past its time ends the generation with its run
   * error; a turn whose tool calls reached the run's limit or filed a blocking issue is stopped,
   * and ends it as the model loop does; a cancel stops the harness and throws
   * `GenerationCancelled`. However it ends, the generation's token is revoked once its last call
   * is kept, each call of the harness's own tools left without a result gets the interrupted
   * one, and then the turn's reply is kept.
   */
  async runTurn(gen: SubscriptionGeneration, tools: GenerationTools): Promise<void> {
    if (tools.run.cancel_event?.aborted) {
      throw new GenerationCancelled();
    }
    const { grant, access } = this.services.mcp.open(gen, tools);
    const turn = this.openTurn(gen, tools, grant);
    try {
      if (!(await this.startTurn(gen, turn, access))) {
        return;
      }
      const ending = await this.pollToEnd(gen, tools, turn);
      await this.noteSession(gen.runId, turn, stringOrNull(ending.result?.session_id));
      if (ending.settled === "cancelled") {
        throw new GenerationCancelled();
      }
      await this.recordEnding(gen, turn, ending);
    } finally {
      await this.services.mcp.close(grant);
      await this.resolveHarnessCalls(gen.runId, turn.harness);
      await this.releaseReply(gen, turn);
    }
  }

  /**
   * Ends the generation as its turn ended: with the stop the run's tool calls asked for, or the
   * step limit its CLI stopped at, the way the model loop ends on them, else with the run error of
   * a turn that did not exit cleanly. A turn whose harness never connected to the guild's tools it
   * was offered records that first, so the error of how the turn ended stays the run's last.
   */
  private async recordEnding(gen: SubscriptionGeneration, turn: HarnessRunTurn, ending: HarnessTurnEnding): Promise<void> {
    const { db, events } = this.services;
    if (harnessNeverConnected(turn.grant)) {
      const unconnected = unconnectedTurnFailure(gen, turn.log_path);
      await events.recordError(gen, unconnected.code, unconnected);
    }
    const stop = turn.grant.stop;
    if (stop?.kind === "blocked") {
      await events.recordError(gen, "generation.blocked", new GenerationBlocked(stop.issueId));
      return;
    }
    if (stop?.kind === "max_tool_calls") {
      await events.recordError(
        gen,
        "generation.max_tool_calls",
        new RunLimitError("generation.max_tool_calls", TOOL_CALL_LIMIT_MESSAGE),
      );
      await completeIfActive(db, gen.runId);
      return;
    }
    if (ending.settled === "exited" && ending.result?.max_turns === true) {
      await events.recordError(gen, "generation.max_steps", new RunLimitError("generation.max_steps", STEP_LIMIT_MESSAGE));
      return;
    }
    const failure = await this.turnFailure(gen, turn, ending);
    if (failure !== null) {
      await events.recordError(gen, failure.code, failure);
    }
  }

  /** The run error of a turn that did not exit cleanly, naming memory when the kernel ended its CLI for it; null for one that did. */
  private async turnFailure(
    gen: SubscriptionGeneration,
    turn: HarnessRunTurn,
    ending: HarnessTurnEnding,
  ): Promise<HarnessTurnError | null> {
    const kill = isCliKilled(ending) ? await this.cliMemoryKill(gen.agent) : null;
    return kill === null
      ? harnessTurnFailure(gen, ending, turn.log_path)
      : outOfMemoryTurnFailure(gen, memoryKillCause(kill));
  }

  /** What ended the agent's CLI for memory; null when nothing did, or the container does not tell, which the check after the turn reports. */
  private async cliMemoryKill(agent: AgentRow): Promise<MemoryKill | null> {
    try {
      return await this.services.memory.claimKill(agent.instance_id);
    } catch {
      return null;
    }
  }

  /**
   * Ends the turn a subscription agent's run lost when the orchestrator restarted: its harness is
   * stopped on the agent's machine while that runs, once its log is read, and its container is
   * retired unless the stop is confirmed. The session its result names is kept for the run's next
   * turn, each call of the harness's own tools left without a result gets the interrupted one, and
   * a reply records the tokens the log reported, unless the turn's reply recorded them before the
   * restart. A run of no subscription agent, or with no turn, is left as it is.
   */
  async endLostTurn(run: ActiveRunRow): Promise<void> {
    const turn = run.metadata.harness_turn;
    if (turn === undefined || modelSourceOf(run.config_snapshot).kind !== "subscription") {
      return;
    }
    const { stopped, session, log } = await this.stopLostHarness(run, turn);
    await this.retireUnstopped(run.instance_id, stopped);
    const { launching, ...launched } = turn;
    if (launching === true || (session !== null && session !== turn.session_id)) {
      await this.services.db.mergeRunMetadata(
        run.id,
        { harness_turn: { ...launched, session_id: session ?? turn.session_id } },
        new Date(),
      );
    }
    await this.resolveHarnessCalls(run.id, turn.harness);
    if (log !== null) {
      await this.recordLostTurnUsage(run.id, turn, log);
    }
  }

  /**
   * Stops a lost turn's harness on its agent's machine once its whole log is read: the session
   * its result names, null when it names none; and the steps of the log, null when the turn's call
   * has no state left there. Both are null, and nothing is known to have stopped, when the
   * container cannot be reached, as on a host the boot could not read, or when the read or the stop
   * did not go through, which is logged. A turn whose call has no state left ended, its result read,
   * unless it was launching: its CLI may start yet.
   */
  private async stopLostHarness(run: ActiveRunRow, turn: RunHarnessTurn): Promise<LostHarness> {
    const { db, machines } = this.services;
    try {
      const agent = await db.getAgent(run.agent_id, run.instance_id);
      const sandbox = agent ? await machines.runningSandbox(agent) : null;
      if (agent === null || sandbox === null) {
        return { stopped: false, session: null, log: null };
      }
      const ops = maintenanceRun(run.id, agent, sandbox);
      const log = await readTurnLog(ops, turn);
      const { stopped, missing, result } = await stopHarness(ops, turn.call_id, turn.harness);
      return { stopped: stopped || (missing && turn.launching !== true), session: stringOrNull(result?.session_id), log };
    } catch (error) {
      writeLog("warn", errorMessage(error), {
        run_id: run.id,
        agent_id: run.agent_id,
        operation: "harness.stop",
        error_type: errorName(error),
      });
      return { stopped: false, session: null, log: null };
    }
  }

  /**
   * Retires the instance's container unless its turn's harness `stopped`, which is null when it was
   * not asked to: one that may still run shares the home with the next turn's. The container is
   * replaced before the instance's next start; a stopped instance has none.
   */
  private async retireUnstopped(instanceId: InstanceId | null, stopped: boolean | null): Promise<void> {
    if (stopped === false && instanceId !== null) {
      await this.services.db.retireRuntime(instanceId);
    }
  }

  /**
   * Records on an empty reply of the lost turn the tokens its log, `log`, reported: the harness's
   * report of the whole turn, else those of the model calls it reported, else that it reported
   * none; nothing when a reply of the turn's generation recorded them before the restart.
   */
  private async recordLostTurnUsage(runId: string, turn: RunHarnessTurn, log: HarnessTurnStep[]): Promise<void> {
    const rows = await this.services.db.listMessages(runId);
    if (rows.some((row) => row.metadata.generation === turn.generation && row.metadata.usage_extent !== undefined)) {
      return;
    }
    const { reported, model_calls } = harnessTurnTokens(log);
    const usage =
      reported === null
        ? unreportedUsageRecord(model_calls)
        : subscriptionUsageRecord(await this.reportedTurnUsage(runId, turn.harness, reported));
    await this.services.events.commitMessage(runId, { role: "assistant", content: "" }, {
      generation: turn.generation,
      from_harness: turn.harness,
      ...usage,
    });
  }

  /**
   * Gives each call of the harness's own tools in the run's history that has no result the
   * interrupted one; the calls of its Guilds tools are the run's own, resolved as a model's are.
   */
  private async resolveHarnessCalls(runId: string, harness: Harness): Promise<void> {
    const { db, events } = this.services;
    const harnessRows = (await db.listMessages(runId)).filter((row) => row.metadata.from_harness !== undefined);
    for (const [call, generation] of pendingToolCalls(harnessRows)) {
      const [payload, metadata] = interruptedHarnessToolRecord(call, generation, harness);
      await events.commitMessage(runId, payload, metadata);
    }
  }

  /**
   * The turn of the generation under `grant`, its clock started, resuming the session the run's
   * last turn left, in the repository the generation placed when it placed one alone.
   */
  private openTurn(gen: SubscriptionGeneration, tools: GenerationTools, grant: HarnessGrant): HarnessRunTurn {
    const callId = harnessTurnCallId(gen);
    const placed = tools.run.code_repositories;
    return {
      harness: gen.snapshot.harness,
      ops: opsRun(tools.run),
      grant,
      call_id: callId,
      generation: gen.generation,
      repository: placed.length === 1 ? (placed[0] ?? null) : null,
      log_path: harnessLogPath(gen.runId, callId),
      read: HARNESS_TURN_STEPS[gen.snapshot.harness](callId),
      deadline: Date.now() + gen.snapshot.max_turn_minutes * harnessTurnTiming.minuteMs,
      session: gen.run.metadata.harness_turn?.session_id ?? null,
      offset: 0,
      failures: 0,
      pending: new Map(),
      held: null,
      model_calls: new Map(),
      tokens: "not_started",
    };
  }

  /**
   * Starts the CLI on the run's system prompt with the generation's messages, given the MCP server
   * at `mcp`, once the images they carry are in the agent's home; false when it did not start, and
   * the run says why.
   */
  private async startTurn(gen: SubscriptionGeneration, turn: HarnessRunTurn, mcp: HarnessMcpAccess): Promise<boolean> {
    const rows = withSharedImages(await this.services.db.listMessages(gen.runId), gen.sharedImages);
    const { system, prompt } = harnessTurnPrompt(rows, turn.ops.agent_home);
    try {
      await placeAttachments(
        this.services.attachments,
        { orgId: gen.agent.org_id, runId: gen.runId, workspaceDir: turn.ops.workspace_dir, images: gen.sharedImages },
        runAttachments(rows),
      );
      await this.launchTurn(gen, turn, {
        harness: turn.harness,
        prompt,
        repository: turn.repository,
        system_prompt: system,
        mcp,
        session_id: turn.session,
        model: gen.snapshot.harness_model,
        effort: gen.snapshot.harness_effort,
        max_turns: HARNESS_TAKES_MAX_TURNS[turn.harness] ? gen.snapshot.max_steps : null,
      });
      turn.tokens = "unreported";
      return true;
    } catch (error) {
      const label = HARNESS_INFO[turn.harness].label;
      const refused = new HarnessTurnError(
        "harness.start",
        `${label} did not start: ${errorMessage(error)}`,
        { cause: error },
      );
      await this.services.events.recordError(gen, refused.code, refused);
      return false;
    }
  }

  /**
   * Launches the turn's CLI as `start` says, the turn on the run's record from before. A launch that
   * fails may have started it: the harness is stopped, and its container retired unless the harness
   * was seen to exit, or the launch was refused and left nothing.
   */
  private async launchTurn(gen: SubscriptionGeneration, turn: HarnessRunTurn, start: HarnessStart): Promise<void> {
    await this.recordTurn(gen.runId, { ...turnRecord(turn), launching: true });
    try {
      await launchHarness(turn.ops, turn.call_id, start);
    } catch (error) {
      const { stopped, missing } = await stopHarness(turn.ops, turn.call_id, turn.harness);
      await this.retireUnstopped(gen.agent.instance_id, stopped || (missing && error instanceof HelperRefusedError));
      await this.recordTurn(gen.runId, turnRecord(turn));
      throw error;
    }
  }

  /**
   * Records on the run that the turn's CLI started and polls it to the end; any way out but its exit
   * stops the harness, and retires its container when the stop is not confirmed. A turn whose state
   * is gone has nothing to stop it by, so its container is retired.
   */
  private async pollToEnd(
    gen: SubscriptionGeneration,
    tools: GenerationTools,
    turn: HarnessRunTurn,
  ): Promise<HarnessTurnEnding> {
    let settled: TurnSettled;
    try {
      await this.recordTurn(gen.runId, turnRecord(turn));
      settled = await this.pollUntilSettled(gen, tools, turn);
    } catch (error) {
      const { stopped } = await stopHarness(turn.ops, turn.call_id, turn.harness);
      await this.retireUnstopped(gen.agent.instance_id, stopped);
      throw error;
    }
    const ending = settled === "stopped"
      ? { settled, ...(await stopHarness(turn.ops, turn.call_id, turn.harness)) }
      : await endHarnessTurn(turn.ops, turn.call_id, turn.harness, settled);
    await this.retireUnstopped(gen.agent.instance_id, settled === "missing" ? false : ending.stopped);
    return ending;
  }

  /** Polls the harness, keeping its rows, until it exits, is lost, or must be stopped. */
  private async pollUntilSettled(
    gen: SubscriptionGeneration,
    tools: GenerationTools,
    turn: HarnessRunTurn,
  ): Promise<TurnSettled> {
    for (;;) {
      const settled = turnInterruption(tools.run, turn) ?? (await this.pollTurnOnce(gen, tools, turn));
      if (settled !== null) {
        return settled;
      }
      await pause(
        Math.min(harnessTurnTiming.pollMs, Math.max(0, turn.deadline - Date.now())),
        tools.run.cancel_event,
      );
    }
  }

  /**
   * One poll of the turn, once the repository tokens that near their expiry are replaced, its new
   * events kept as rows redacted with the turn's token and the generation's secrets, those tokens
   * included.
   */
  private async pollTurnOnce(gen: SubscriptionGeneration, tools: GenerationTools, turn: HarnessRunTurn): Promise<Settled | null> {
    let polled: HarnessPollResult;
    try {
      await tools.hooks.before_command?.();
      polled = await pollHarness(turn.ops, turn.call_id, turn.harness, turn.offset);
    } catch (error) {
      return countFailedTurnPoll(turn, errorMessage(error));
    }
    turn.failures = 0;
    if (polled.poll.missing === true) {
      return "missing";
    }
    turn.offset = polled.poll.offset ?? turn.offset;
    await this.noteSession(gen.runId, turn, stringOrNull(polled.poll.session_id));
    await this.keepEvents(gen, { ...turn.grant.tools.secrets, ...tools.secrets }, turn, polled.events);
    return polled.poll.exited === true ? "exited" : null;
  }

  /** Keeps the rows of the harness's events one poll read, in order. */
  private async keepEvents(
    gen: SubscriptionGeneration,
    secrets: Record<string, string>,
    turn: HarnessRunTurn,
    raw: string,
  ): Promise<void> {
    for (const step of turn.read(raw, secrets)) {
      if (step.kind === "message") {
        await this.keepMessage(gen, turn, step.payload);
      } else if (step.kind === "result") {
        await this.releaseHeld(gen, turn, null);
        await this.keepResult(gen, secrets, turn, step);
      } else if (step.kind === "model_call_usage") {
        turn.model_calls.set(step.call, step.usage);
      } else {
        await this.keepUsage(gen, turn, step);
      }
    }
  }

  /**
   * Keeps a message of the harness's as an assistant row once the message before it is kept; its
   * tool calls wait for their results, and a message without any is held until the next event.
   */
  private async keepMessage(gen: SubscriptionGeneration, turn: HarnessRunTurn, payload: AssistantMessage): Promise<void> {
    await this.releaseHeld(gen, turn, null);
    if (!toolCallsOf(payload).length) {
      turn.held = payload;
      return;
    }
    await this.services.events.commitMessage(gen.runId, payload, {
      generation: gen.generation,
      from_harness: turn.harness,
    });
    const seen = Date.now();
    for (const call of toolCallsOf(payload)) {
      turn.pending.set(call.id, { call, seen });
    }
  }

  /**
   * Keeps the result of a call the harness made as its tool row, redacted with `secrets` and cut at
   * the cap the turn's run holds, after the call's own row when the log announced it only with its
   * result; a result for no call it made is dropped.
   */
  private async keepResult(
    gen: SubscriptionGeneration,
    secrets: Record<string, string>,
    turn: HarnessRunTurn,
    step: HarnessResultStep,
  ): Promise<void> {
    const id = step.result.tool_use_id;
    if (!turn.pending.has(id) && step.call !== null) {
      await this.keepMessage(gen, turn, { role: "assistant", content: "", tool_calls: [step.call] });
    }
    const pending = turn.pending.get(id);
    if (pending === undefined) {
      return;
    }
    turn.pending.delete(id);
    const [payload, metadata] = harnessToolRecord(step.result, pending.call, Date.now() - pending.seen, {
      secrets,
      result_caps: turn.grant.tools.run.result_caps,
    });
    await this.services.events.commitMessage(gen.runId, payload, {
      generation: gen.generation,
      ...metadata,
    });
  }

  /**
   * Keeps the tokens the turn spent on the message it holds, its reply, or on an empty reply when
   * it holds none; a session's total counts only what the run's earlier turns did not.
   */
  private async keepUsage(gen: SubscriptionGeneration, turn: HarnessRunTurn, step: HarnessUsageStep): Promise<void> {
    turn.tokens = "recorded";
    await this.releaseHeld(gen, turn, subscriptionUsageRecord(await this.reportedTurnUsage(gen.runId, turn.harness, step)));
  }

  /** The turn's tokens its harness reported at its end: the turn's own, or what its session's total holds past the run's earlier replies of `harness`. */
  private async reportedTurnUsage(runId: string, harness: Harness, step: HarnessUsageStep): Promise<TokenUsage> {
    if (step.kind === "turn_usage") {
      return step.usage;
    }
    const kept = (await this.services.db.listMessages(runId)).flatMap((row) =>
      row.metadata.from_harness === harness && row.metadata.usage !== undefined ? [row.metadata.usage] : [],
    );
    return sessionTurnUsage(step.usage, kept);
  }

  /**
   * Keeps the message the turn holds as an assistant row, recording `usage`, the turn's tokens,
   * when they came after it; with `usage` and no message held, an empty reply records them.
   */
  private async releaseHeld(gen: SubscriptionGeneration, turn: HarnessRunTurn, usage: HarnessUsageRecord | null): Promise<void> {
    const held = turn.held;
    turn.held = null;
    if (held === null && usage === null) {
      return;
    }
    await this.services.events.commitMessage(gen.runId, held ?? { role: "assistant", content: "" }, {
      generation: gen.generation,
      from_harness: turn.harness,
      ...usage,
    });
  }

  /**
   * Keeps the message the turn still holds once it ended; a turn that started and ended without
   * its harness's report of the whole turn records on its reply the tokens of the model calls the
   * harness reported, or that it reported none.
   */
  private async releaseReply(gen: SubscriptionGeneration, turn: HarnessRunTurn): Promise<void> {
    const unreported = turn.tokens === "unreported";
    turn.tokens = "recorded";
    await this.releaseHeld(gen, turn, unreported ? unreportedUsageRecord([...turn.model_calls.values()]) : null);
  }

  /** Keeps the session the harness reported, so the run's next turn resumes it. */
  private async noteSession(
    runId: string,
    turn: HarnessRunTurn,
    seen: string | null,
  ): Promise<void> {
    if (seen === null || seen === turn.session) {
      return;
    }
    turn.session = seen;
    await this.recordTurn(runId, turnRecord(turn));
  }

  private async recordTurn(runId: string, record: RunHarnessTurn): Promise<void> {
    await this.services.db.mergeRunMetadata(runId, { harness_turn: record }, new Date());
  }
}

/** The turn as its run records it once its CLI was launched. */
function turnRecord(turn: HarnessRunTurn): RunHarnessTurn {
  return {
    call_id: turn.call_id,
    generation: turn.generation,
    harness: turn.harness,
    session_id: turn.session,
    log_path: turn.log_path,
  };
}

/**
 * The steps of the whole log of the turn `turn` names, read from its start, as many polls as it
 * takes, without its text redacted, since only its tokens are kept; null when the turn's call has
 * no state left on the machine.
 */
async function readTurnLog(ops: ToolRun, turn: RunHarnessTurn): Promise<HarnessTurnStep[] | null> {
  const read = HARNESS_TURN_STEPS[turn.harness](turn.call_id);
  const steps: HarnessTurnStep[] = [];
  let offset = 0;
  for (;;) {
    const { poll, events } = await pollHarness(ops, turn.call_id, turn.harness, offset);
    if (poll.missing === true) {
      return offset === 0 ? null : steps;
    }
    steps.push(...read(events, {}));
    const reached = poll.offset ?? offset;
    if (reached <= offset) {
      return steps;
    }
    offset = reached;
  }
}

/** Why the turn must end before its next poll: a cancel, the run's tool calls asking for its stop, or its time; null for none. */
function turnInterruption(run: ToolRun, turn: HarnessRunTurn): TurnSettled | null {
  if (run.cancel_event?.aborted) {
    return "cancelled";
  }
  if (turn.grant.stop !== null) {
    return "stopped";
  }
  return Date.now() >= turn.deadline ? "timed_out" : null;
}

function countFailedTurnPoll(turn: HarnessRunTurn, message: string): Settled | null {
  turn.failures += 1;
  if (turn.failures < HARNESS_POLL_FAILURES_MAX) {
    return null;
  }
  writeLog("warn", message, {
    run_id: turn.ops.run_id,
    agent_id: turn.ops.agent_id,
    operation: "harness.poll",
  });
  return "unresponsive";
}
