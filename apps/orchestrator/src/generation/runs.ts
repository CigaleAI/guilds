import { ArtifactError } from "../artifacts/errors.js";
import { PolicyError } from "../policy/index.js";
import type { AttachmentRef } from "../attachments/index.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import {
  completeGroupDelivery,
  createGroupRun,
  createRun,
  createScheduleRun,
  getRun,
  type ScheduleOccurrence,
} from "../db/runs.js";
import { ScheduleOccurrenceTaken } from "../db/errors.js";
import {
  getAgentSchedule,
  listDueSchedules,
  markScheduleFired,
  markScheduleTriggered,
  type ScheduleRow,
} from "../db/schedules.js";
import { iso, runItem, type RunView } from "../db/views.js";
import {
  DeliveryBusyError,
  DeliveryCreateError,
  DeliveryDisabledError,
  type GroupDelivery,
} from "../groupchat/delivery.js";
import { groupChatUserMessage, wakeMessage } from "../groupchat/wake.js";
import { newId } from "../lib/ids.js";
import { sleep } from "../lib/event.js";
import { scheduleWakeUserMessage } from "../schedules/item.js";
import type { Schedules } from "../schedules/service.js";
import { planAfterFire, rowTiming } from "../schedules/timing.js";
import { ROUTINE_RUNNING, type ActiveGenerations } from "./active-generations.js";
import {
  AgentDisabledError,
  ConflictError,
  isAdmissionRefusal,
  logOperationFailure,
  RunRequestError,
  type OperationFailure,
} from "./errors.js";
import type { RunPreparation } from "./prepare.js";
import {
  preparedPromptHashes,
  preparedRunMetadata,
  preparedSnapshot,
  type PreparedRun,
} from "./snapshot.js";
import type { RunVideos } from "./videos.js";
import type { RunWakes } from "./wakes.js";

/** The db/ functions runs are created and delivered through. */
export type RunsDatabase = {
  getRun: BoundQuery<typeof getRun>;
  createRun: BoundQuery<typeof createRun>;
  createGroupRun: BoundQuery<typeof createGroupRun>;
  createScheduleRun: BoundQuery<typeof createScheduleRun>;
  completeGroupDelivery: BoundQuery<typeof completeGroupDelivery>;
  listDueSchedules: BoundQuery<typeof listDueSchedules>;
  markScheduleFired: BoundQuery<typeof markScheduleFired>;
  getAgentSchedule: BoundQuery<typeof getAgentSchedule>;
  markScheduleTriggered: BoundQuery<typeof markScheduleTriggered>;
};

/** The db/ functions runs are created and delivered through, on `db`. */
export function runsDatabase(db: Queryable): RunsDatabase {
  return {
    getRun: bindQuery(db, getRun),
    createRun: bindQuery(db, createRun),
    createGroupRun: bindQuery(db, createGroupRun),
    createScheduleRun: bindQuery(db, createScheduleRun),
    completeGroupDelivery: bindQuery(db, completeGroupDelivery),
    listDueSchedules: bindQuery(db, listDueSchedules),
    markScheduleFired: bindQuery(db, markScheduleFired),
    getAgentSchedule: bindQuery(db, getAgentSchedule),
    markScheduleTriggered: bindQuery(db, markScheduleTriggered),
  };
}

/**
 * How a due schedule's wake-up went: its run started, its agent became busy or disabled and the
 * schedule stays due, or the run could not be created and the schedule moves on.
 */
type ScheduleWake =
  | { outcome: "started" }
  | { outcome: "busy" }
  | { outcome: "disabled" }
  | { outcome: "taken" }
  | { outcome: "failed"; failure: OperationFailure };

/** How an operator opens a direct run: who opened it, and the instance picked for it, if any. */
export type DirectRunStart = { startedByUserId?: string | null; instanceId?: string };

/** Where a created run generates: its agent and instance, and the routine it reserves when it is a routine's. */
type DeliverySeat = { agentId: string; instanceId: string; scheduleId?: string };

/** How a created run starts generating: the loop admits it, ends it, and generates it. */
export type GenerationStarter = {
  /** With `scheduleId`, the generation also reserves that routine until it ends. */
  beginGeneration(runId: string, agentId: string, instanceId?: string, scheduleId?: string): Promise<void>;
  endGeneration(runId: string): void;
  generateInBackground(runId: string, generation: number): void;
};

/** What runs are created with, built once by the loop. */
export type RunsServices = {
  db: RunsDatabase;
  preparation: RunPreparation;
  generations: ActiveGenerations;
  schedules: Schedules;
  starter: GenerationStarter;
  wakes: Pick<RunWakes, "fireDueWakes">;
  videos: Pick<RunVideos, "tick">;
};

/**
 * Creates the runs of a loop's agents: those an operator opens, those the group chat delivers,
 * and those a schedule wakes. A run created with a
 * message starts generating at once; the scheduler fires the due wake-ups, wakes the due
 * schedules, then follows the video jobs, each tick.
 */
export class Runs {
  private readonly db: RunsDatabase;
  private readonly preparation: RunPreparation;
  private readonly generations: ActiveGenerations;
  private readonly schedules: Schedules;
  private readonly starter: GenerationStarter;
  private readonly wakes: Pick<RunWakes, "fireDueWakes">;
  private readonly videos: Pick<RunVideos, "tick">;
  /** The video tick under way; a tick that outlasts the scheduler's is not started again beside itself. */
  private videoTick: Promise<void> | null = null;
  private scheduler: { abort: AbortController; task: Promise<void> } | null = null;

  constructor(
    services: RunsServices,
    private readonly schedulerTickMs: number,
  ) {
    this.db = services.db;
    this.preparation = services.preparation;
    this.generations = services.generations;
    this.schedules = services.schedules;
    this.starter = services.starter;
    this.wakes = services.wakes;
    this.videos = services.videos;
  }

  /**
   * Opens a direct run, started by `start.startedByUserId` when a person opened it, on
   * `start.instanceId` when the operator picked one. A run with a message or images starts
   * generating on the picked or first eligible instance; one with neither waits for its first
   * message on the picked or least loaded `ready` instance.
   */
  async createRun(
    agentId: string,
    message: string | null,
    attachments: AttachmentRef[] = [],
    start: DirectRunStart = {},
  ): Promise<RunView> {
    const opening = message === null && attachments.length ? "" : message;
    const startedByUserId = start.startedByUserId ?? null;
    const instanceId = start.instanceId ?? (await this.directInstance(agentId, opening !== null));
    const prepared = await this.preparation.prepare(agentId, null, undefined, instanceId);
    if (opening !== null && this.generations.isInstanceBusy({ agentId, instanceId: prepared.agent.instance_id })) {
      throw new RunRequestError(409, "agent is already generating");
    }
    const runId = newId("r");
    const runMetadata = preparedRunMetadata(prepared);
    const create = () =>
      this.db.createRun(
        {
          runId,
          agentId,
          instanceId: prepared.agent.instance_id,
          configSnapshot: preparedSnapshot(prepared, "direct"),
          systemContent: prepared.system,
          taskContent: prepared.task,
          userContent: opening,
          ...preparedPromptHashes(prepared),
          startedByUserId,
          ...(runMetadata ? { runMetadata } : {}),
          ...(attachments.length ? { userMetadata: { attachments } } : {}),
        },
        new Date(),
      );
    if (opening === null) {
      await create();
    } else {
      try {
        await this.startCreated(runId, { agentId, instanceId: prepared.agent.instance_id }, create);
      } catch (error) {
        if (isAdmissionRefusal(error)) {
          throw new RunRequestError(409, error.message);
        }
        throw error;
      }
    }
    const row = await this.db.getRun(runId);
    if (row === null) {
      throw new RunRequestError(404, "run not found");
    }
    return runItem(row, this.generations.isGenerating(row.id));
  }

  /** The instance a direct run goes to when the operator picked none; 409 while none can take it. */
  private async directInstance(agentId: string, generates: boolean): Promise<string> {
    const instanceId = generates
      ? await this.generations.dispatchInstance(agentId)
      : await this.generations.idleInstance(agentId);
    if (instanceId === null) {
      throw new RunRequestError(409, generates ? "agent is already generating" : "no instance is ready");
    }
    return instanceId;
  }

  /** Creates the group run a delivery asks for, waits for its generation, and completes the delivery. */
  async deliverGroupRun(delivery: GroupDelivery): Promise<void> {
    const { agentId, throughSeq, deliveredThrough, recipients } = delivery;
    const prepared = await this.preparedDelivery(agentId, throughSeq, deliveredThrough);
    const projected = [
      groupChatUserMessage({
        members: prepared.members,
        rows: prepared.historyRows,
        viewerName: prepared.agent.name,
        deliveredThrough,
      }),
    ];
    const runId = delivery.runId ?? newId("r");
    // An interrupt before admission drops the delivery: no run, and the cursor moves past it.
    if (delivery.interrupted?.()) return;
    const runMetadata = preparedRunMetadata(prepared, recipients ? { recipients } : null);
    const woke = wakeMessage(prepared.historyRows, agentId, deliveredThrough);
    await this.startDelivery(runId, { agentId, instanceId: prepared.agent.instance_id }, () =>
      this.db.createGroupRun(
        {
          runId,
          agentId,
          instanceId: prepared.agent.instance_id,
          configSnapshot: preparedSnapshot(prepared, "group"),
          systemContent: prepared.system,
          taskContent: prepared.task,
          projected,
          throughSeq,
          ...preparedPromptHashes(prepared),
          wakeGroupMessageId: woke ? Number(woke.id) : null,
          ...(runMetadata ? { runMetadata } : {}),
        },
        new Date(),
      ),
    );
    // An interrupt between that check and the run's creation found nothing to cancel.
    if (delivery.interrupted?.()) this.generations.cancelEvent(runId)?.set();
    await this.generations.task(runId);
    await this.db.completeGroupDelivery(
      { id: runId, agent_id: agentId, group_chat_through_seq: throughSeq },
      new Date(),
    );
  }

  /**
   * Creates and starts, as `runId`, the run a schedule wakes its agent with. The run reserves the
   * schedule until its generation ends. With `occurrence`, the run is that occurrence's and the
   * schedule advances in the transaction that creates it. A routine pinned to an instance runs
   * on that instance alone.
   */
  async deliverScheduleRun(schedule: ScheduleRow, runId: string = newId("r"), occurrence?: ScheduleOccurrence): Promise<void> {
    const agentId = schedule.agent_id;
    const prepared = await this.preparedDelivery(agentId, null, undefined, schedule.instance_id);
    const instruction = await this.schedules.instructionFor(agentId, schedule);
    const expanded = await this.preparation.routineInstruction(prepared.agent, instruction).catch((error: Error) => {
      if (error instanceof ArtifactError) throw new DeliveryCreateError(error.message);
      throw error;
    });
    const wake = scheduleWakeUserMessage({
      id: schedule.id,
      timing: rowTiming(schedule),
      instruction,
      expanded,
      previousRunAt: schedule.last_run_at ? iso(schedule.last_run_at) : null,
    });
    await this.startDelivery(runId, { agentId, instanceId: prepared.agent.instance_id, scheduleId: schedule.id }, () =>
      this.db.createScheduleRun(
        {
          runId,
          agentId,
          instanceId: prepared.agent.instance_id,
          configSnapshot: preparedSnapshot(prepared, "schedule"),
          systemContent: prepared.system,
          taskContent: prepared.task,
          projected: [wake],
          ...preparedPromptHashes(prepared),
          scheduleId: schedule.id,
          runMetadata: { ...(preparedRunMetadata(prepared) ?? {}), instruction_hash: wake[1].instruction_hash },
          ...(occurrence ? { occurrence } : {}),
        },
        new Date(),
      ),
    );
  }

  /**
   * Starts one extra run of the agent's routine now, the way its wake-up would, and returns the
   * run's id. The guild switch controls automatic runs. A due routine is reserved for the
   * scheduler only while that switch is on. A manual run updates only the last wake-up.
   */
  async triggerScheduleRun(agentId: string, scheduleId: string, now: Date = new Date()): Promise<string> {
    const row = await this.db.getAgentSchedule(agentId, scheduleId);
    if (row === null) {
      throw new RunRequestError(404, "schedule not found");
    }
    if (row.paused) {
      throw new RunRequestError(409, "the routine is paused; resume it to trigger it");
    }
    if (row.guild_routines_enabled && new Date(row.next_run_at).getTime() <= now.getTime()) {
      throw new RunRequestError(409, "the routine is already due; the scheduler starts it");
    }
    if (this.generations.isScheduleReserved(row.id)) {
      throw new RunRequestError(409, ROUTINE_RUNNING);
    }
    const runId = newId("r");
    try {
      await this.deliverScheduleRun(row, runId);
    } catch (error) {
      if (error instanceof DeliveryBusyError) {
        throw new RunRequestError(409, this.generations.isScheduleReserved(row.id) ? ROUTINE_RUNNING : "agent is already generating");
      }
      if (error instanceof DeliveryDisabledError || error instanceof DeliveryCreateError) {
        throw new RunRequestError(409, error.message);
      }
      throw error;
    }
    await this.db.markScheduleTriggered(row.id, now);
    return runId;
  }

  /**
   * Wakes each due schedule whose agent is free, and plans its next wake-up. A schedule whose
   * agent is busy or disabled stays due for the next tick; one whose run cannot be created is
   * logged and moves on.
   */
  async fireDueSchedules(now?: Date): Promise<void> {
    const when = now ?? new Date();
    for (const row of await this.db.listDueSchedules(when)) {
      // A routine whose run still generates keeps its next occurrence due until that run ends; one
      // whose agent, or whose pinned instance, has no instance available stays due for the next tick.
      if (
        this.generations.isScheduleReserved(row.id) ||
        !(await this.generations.hasAvailableInstance(row.agent_id, row.instance_id))
      ) {
        continue;
      }
      const next = planAfterFire(row, when);
      const wake = await this.wakeSchedule(row, { scheduledFor: new Date(row.next_run_at), firedAt: when, next });
      if (wake.outcome !== "failed") {
        // A started run advanced the schedule as it was created; a taken occurrence was advanced by the run that took it.
        continue;
      }
      logOperationFailure(wake.failure);
      await this.db.markScheduleFired(row.id, when, next);
    }
  }

  /** Delivers the run a due schedule wakes its agent with, and says how the wake-up went. */
  private async wakeSchedule(schedule: ScheduleRow, occurrence: ScheduleOccurrence): Promise<ScheduleWake> {
    try {
      await this.deliverScheduleRun(schedule, newId("r"), occurrence);
      return { outcome: "started" };
    } catch (error) {
      if (error instanceof ScheduleOccurrenceTaken) {
        return { outcome: "taken" };
      }
      if (error instanceof DeliveryBusyError) {
        return { outcome: "busy" };
      }
      if (error instanceof DeliveryDisabledError) {
        return { outcome: "disabled" };
      }
      const message = error instanceof DeliveryCreateError ? error.message : "schedule wake-up failed";
      return {
        outcome: "failed",
        failure: { message, fields: { agent_id: schedule.agent_id, operation: "schedule.fire" }, error },
      };
    }
  }

  startScheduler(): void {
    if (this.scheduler !== null) {
      return;
    }
    const abort = new AbortController();
    this.scheduler = { abort, task: this.tickSchedules(abort.signal) };
  }

  /** Stops the scheduler, waiting at most 50 ms for the tick under way. */
  async stopScheduler(): Promise<void> {
    const scheduler = this.scheduler;
    this.scheduler = null;
    if (scheduler === null) {
      return;
    }
    scheduler.abort.abort();
    const abortWait = new AbortController();
    await Promise.race([scheduler.task, sleep(50, abortWait.signal)]);
    abortWait.abort();
  }

  /**
   * The run a delivery creates, prepared, on `pinnedInstanceId` when given; a delivery to a busy
   * agent or instance waits, one that cannot be prepared is dropped.
   */
  private async preparedDelivery(
    agentId: string,
    throughSeq: number | null,
    deliveredThrough?: number,
    pinnedInstanceId: string | null = null,
  ): Promise<PreparedRun> {
    let prepared: PreparedRun;
    try {
      const instanceId = await this.generations.dispatchInstance(agentId, pinnedInstanceId);
      if (instanceId === null) {
        throw new DeliveryBusyError();
      }
      prepared = await this.preparation.prepare(agentId, throughSeq, deliveredThrough, instanceId);
    } catch (error) {
      if (error instanceof PolicyError) {
        throw new DeliveryDisabledError(error.message);
      }
      if (error instanceof RunRequestError) {
        throw new DeliveryCreateError(error.detail);
      }
      throw error;
    }
    if (this.generations.isInstanceBusy({ agentId, instanceId: prepared.agent.instance_id })) {
      throw new DeliveryBusyError();
    }
    return prepared;
  }

  /**
   * Starts a delivered run. An agent that became busy meanwhile makes the delivery wait for it to
   * be free; one a blocking issue disabled meanwhile puts the delivery off.
   */
  private async startDelivery(runId: string, seat: DeliverySeat, create: () => Promise<void>): Promise<void> {
    try {
      await this.startCreated(runId, seat, create);
    } catch (error) {
      if (error instanceof ConflictError) {
        throw new DeliveryBusyError();
      }
      if (error instanceof AgentDisabledError || error instanceof PolicyError) {
        throw new DeliveryDisabledError(error.message);
      }
      throw error;
    }
  }

  /** Admits the run's generation, creates the run, and generates it; a run that fails to be created frees its agent. */
  private async startCreated(runId: string, seat: DeliverySeat, create: () => Promise<void>): Promise<void> {
    await this.starter.beginGeneration(runId, seat.agentId, seat.instanceId, seat.scheduleId);
    try {
      await create();
    } catch (error) {
      this.starter.endGeneration(runId);
      throw error;
    }
    this.starter.generateInBackground(runId, 1);
  }

  private async tickSchedules(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await sleep(this.schedulerTickMs, signal);
      if (signal.aborted) {
        return;
      }
      logOperationFailure(await this.fireWakeTick());
      logOperationFailure(await this.fireScheduleTick());
      this.followVideos();
    }
  }

  /**
   * Starts a tick of the video jobs unless one is under way: a video's download may outlast the
   * scheduler's tick, and does not hold the wake-ups and schedules back.
   */
  private followVideos(): void {
    this.videoTick ??= this.videoTickOrFailure().then((failure) => {
      logOperationFailure(failure);
      this.videoTick = null;
    });
  }

  /** Follows the video jobs for one tick; returns the failure of a tick that did not go through. */
  private async videoTickOrFailure(): Promise<OperationFailure | null> {
    try {
      await this.videos.tick();
      return null;
    } catch (error) {
      return { message: "video tick failed", fields: { operation: "video.tick" }, error };
    }
  }

  /**
   * Fires the due wake-ups of one tick, before its schedules, so an agent goes back to work in
   * progress before it starts new work; returns the failure of a tick that did not go through.
   */
  private async fireWakeTick(): Promise<OperationFailure | null> {
    try {
      await this.wakes.fireDueWakes();
      return null;
    } catch (error) {
      return { message: "wake-up tick failed", fields: { operation: "wake.tick" }, error };
    }
  }

  /** Fires the due schedules of one tick; returns the failure of a tick that did not go through, after which the next tick still runs. */
  private async fireScheduleTick(): Promise<OperationFailure | null> {
    try {
      await this.fireDueSchedules();
      return null;
    } catch (error) {
      return { message: "schedule tick failed", fields: { operation: "schedule.tick" }, error };
    }
  }
}
