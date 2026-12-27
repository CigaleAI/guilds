import { newId } from "../lib/ids.js";
import { ScheduleError, validateInstruction, validateScheduleDescription } from "./cron.js";
import { routineChange } from "./changes.js";
import { formatScheduleRow, rowDescription, scheduleItem, type ScheduleItem } from "./item.js";
import type { RoutineChangeInput, RoutineTimingInput } from "./input.js";
import { planWake, rowTiming, validateTiming } from "./timing.js";
import type { ChangeActor } from "../lib/change-actor.js";
import { recordChangeIfAny } from "../db/config-changes.js";
import type {
  ScheduleDefinition,
  ScheduleFields,
  ScheduleKey,
  ScheduleRow,
} from "../db/schedules.js";
import {
  deleteSchedule,
  getSchedule,
  insertSchedule,
  listSchedules,
  listSchedulesForGuild,
  lockSchedule,
  pauseSchedule,
  resumeSchedule,
  setScheduleNextRun,
  updateSchedule,
} from "../db/schedules.js";
import { lockInstanceShared } from "../db/instances.js";
import { bindQuery, bindTransaction, type Queryable, type Transaction } from "../db/pg.js";

/** The db/ functions routines are read and written through, on `db`. */
function scheduleQueries(db: Queryable) {
  return {
    insertSchedule: bindQuery(db, insertSchedule),
    deleteSchedule: bindQuery(db, deleteSchedule),
    getSchedule: bindQuery(db, getSchedule),
    lockSchedule: bindQuery(db, lockSchedule),
    pauseSchedule: bindQuery(db, pauseSchedule),
    resumeSchedule: bindQuery(db, resumeSchedule),
    listSchedules: bindQuery(db, listSchedules),
    listSchedulesForGuild: bindQuery(db, listSchedulesForGuild),
    updateSchedule: bindQuery(db, updateSchedule),
    setScheduleNextRun: bindQuery(db, setScheduleNextRun),
    recordChangeIfAny: bindQuery(db, recordChangeIfAny),
    lockInstanceShared: bindQuery(db, lockInstanceShared),
  };
}

export type ScheduleQueries = ReturnType<typeof scheduleQueries>;

export type ScheduleDatabase = ScheduleQueries & { scheduleTransaction: Transaction<ScheduleQueries> };

/** The routines' queries on `db`, and a transaction that runs them on one client. */
function scheduleDatabase(db: Queryable): ScheduleDatabase {
  return { ...scheduleQueries(db), scheduleTransaction: bindTransaction(db, scheduleQueries) };
}

/** A routine of a guild's listing, with the agent it wakes. */
export type GuildScheduleItem = ScheduleItem & {
  agent: { id: string; name: string; avatar_shape: string; avatar_color: string };
};

/**
 * Routines of agents. Every write takes the actor it is logged against in the
 * routine's change log.
 */
export class Schedules {
  constructor(public db: ScheduleDatabase) {}

  /**
   * Creates the routine `draft` describes for the agent, validated; it starts unpaused unless
   * `draft` pauses it, and runs on any instance unless `draft` pins it to one.
   */
  async create(actor: ChangeActor, agentId: string, draft: RoutineDraft): Promise<ScheduleRow> {
    const timing = validateTiming(draft.when);
    const summary = validateScheduleDescription(draft.description);
    const text = validateInstruction(draft.instruction);
    const now = new Date();
    const scheduleId = newId("sch");
    const paused = draft.paused ?? false;
    return this.db.scheduleTransaction(async (tx) => {
      await assertPinnable(tx, agentId, draft.instanceId ?? null);
      const row = await tx.insertSchedule(
        {
          scheduleId,
          agentId,
          timing,
          description: summary,
          instruction: text,
          wake: paused ? { at: now, windowFires: 0 } : planWake(timing, now),
          paused,
          instanceId: draft.instanceId ?? null,
        },
        now,
      );
      await tx.recordChangeIfAny(actor, routineChange(null, row));
      return row;
    });
  }

  async listForAgent(agentId: string): Promise<string> {
    const rows = await this.db.listSchedules(agentId);
    if (!rows.length) {
      return "no schedules";
    }
    const lines: string[] = [];
    for (const row of rows) {
      lines.push(formatScheduleRow(row, await this.instructionFor(agentId, row)));
    }
    return lines.join("\n\n");
  }

  async listForGuild(guildId: string): Promise<GuildScheduleItem[]> {
    const items: GuildScheduleItem[] = [];
    for (const row of await this.db.listSchedulesForGuild(guildId)) {
      const item = await this.view(row);
      items.push({
        ...item,
        agent: {
          id: row.agent_id,
          name: row.agent_name,
          avatar_shape: row.avatar_shape || "teardrop",
          avatar_color: row.avatar_color || "#7c5cff",
        },
      });
    }
    return items;
  }

  async viewsForAgent(agentId: string): Promise<ScheduleItem[]> {
    const items: ScheduleItem[] = [];
    for (const row of await this.db.listSchedules(agentId)) {
      items.push(await this.view(row));
    }
    return items;
  }

  async view(row: ScheduleRow): Promise<ScheduleItem> {
    const item = scheduleItem(row);
    const instruction = await this.instructionFor(row.agent_id, row);
    item.instruction = instruction;
    item.description = rowDescription(row, instruction);
    return item;
  }

  async instructionFor(_agentId: string, row: ScheduleDefinition): Promise<string> {
    return row.instruction;
  }

  async delete(actor: ChangeActor, agentId: string, scheduleId: string): Promise<ScheduleRow> {
    const token = (scheduleId || "").trim();
    if (!token) {
      throw new ScheduleError("schedule_id is required");
    }
    const row = await this.db.scheduleTransaction(async (tx) => {
      const deleted = await tx.deleteSchedule(agentId, token);
      await tx.recordChangeIfAny(actor, deleted ? routineChange(deleted, null) : null);
      return deleted;
    });
    if (row === null) {
      throw new ScheduleError("schedule not found", 404);
    }
    return row;
  }

  async setPaused(
    actor: ChangeActor,
    agentId: string,
    scheduleId: string,
    paused: boolean,
  ): Promise<ScheduleRow> {
    const token = (scheduleId || "").trim();
    if (!token) {
      throw new ScheduleError("schedule_id is required");
    }
    const row = await this.db.getSchedule(agentId, token);
    if (row === null) {
      throw new ScheduleError("schedule not found", 404);
    }
    const now = new Date();
    const key = { agentId, scheduleId: token };
    const updated = await this.changeSchedule(key, actor, (tx, before) => {
      if (paused) {
        return tx.pauseSchedule(key, now);
      }
      assertResumable(before, { paused: false });
      return tx.resumeSchedule(key, planWake(rowTiming(before), now), now);
    });
    if (updated === null) {
      throw new ScheduleError("schedule not found", 404);
    }
    return updated;
  }

  /**
   * Changes a routine's timing, description, instruction, paused state, or
   * pinned instance; a field left out keeps its value. A new timing, or a
   * resume, plans the next wake-up from now; otherwise the planned one stays.
   */
  async update(
    actor: ChangeActor,
    agentId: string,
    scheduleId: string,
    changes: ScheduleChanges,
  ): Promise<ScheduleRow> {
    const row = await this.db.getSchedule(agentId, (scheduleId || "").trim());
    if (row === null) {
      throw new ScheduleError("schedule not found", 404);
    }
    const now = new Date();
    const key = { agentId, scheduleId: row.id };
    const updated = await this.changeSchedule(key, actor, async (tx, before) => {
      const fields = changedFields(before, changes);
      const replan = !fields.paused && (changes.when !== undefined || before.paused);
      if (changes.paused === false) {
        assertResumable(before, changes);
      }
      const instanceId = changes.instanceId === undefined ? before.instance_id : changes.instanceId;
      if (instanceId !== before.instance_id) {
        await assertPinnable(tx, agentId, instanceId);
      }
      const wake = replan ? planWake(fields.timing, now) : null;
      return tx.updateSchedule(key, { ...fields, instanceId, wake }, now);
    });
    if (updated === null) {
      throw new ScheduleError("schedule not found", 404);
    }
    return updated;
  }

  /** Runs `write` on one routine, locked, and logs what it changed against `actor`; null when it is gone. */
  private changeSchedule(
    key: ScheduleKey,
    actor: ChangeActor,
    write: (tx: ScheduleQueries, before: ScheduleRow) => Promise<ScheduleRow | null>,
  ): Promise<ScheduleRow | null> {
    return this.db.scheduleTransaction(async (tx) => {
      const before = await tx.lockSchedule(key);
      if (before === null) {
        return null;
      }
      const after = await write(tx, before);
      await tx.recordChangeIfAny(actor, after ? routineChange(before, after) : null);
      return after;
    });
  }

  async releaseGuild(guildId: string): Promise<void> {
    const now = new Date();
    for (const row of await this.db.listSchedulesForGuild(guildId)) {
      if (row.paused) continue;
      const at = scheduleInstant(row.next_run_at);
      if (at === null || at > now.getTime()) continue;
      await this.db.setScheduleNextRun(row.id, planWake(rowTiming(row), now), now);
    }
  }
}

/** The routines of agents, read and written on `db`. */
export function agentSchedules(db: Queryable): Schedules {
  return new Schedules(scheduleDatabase(db));
}

/**
 * A new routine: when it runs, what it is for, what the agent is told, whether it starts paused,
 * and the instance it is pinned to (null or absent runs it on any).
 */
export type RoutineDraft = {
  when: RoutineTimingInput;
  description: string;
  instruction: string;
  paused?: boolean;
  instanceId?: string | null;
};

/** What an update may change; a key left out keeps the routine's value. `instanceId` null runs it on any instance. */
export type ScheduleChanges = {
  when?: RoutineTimingInput;
  description?: string;
  instruction?: string;
  paused?: boolean;
  instanceId?: string | null;
};

/**
 * Refuses, 422, a pin to anything but a `ready` instance of the agent, which stays so until the
 * transaction `tx` runs ends; null, any instance, passes.
 */
async function assertPinnable(tx: ScheduleQueries, agentId: string, instanceId: string | null): Promise<void> {
  if (instanceId === null) {
    return;
  }
  const instance = await tx.lockInstanceShared(agentId, instanceId);
  if (instance?.state !== "ready") {
    throw new ScheduleError("instance_id must name a ready instance of the agent");
  }
}

/**
 * Refuses, 409, to resume a routine its instance's removal paused unless `changes` pick its
 * instance, another or any: that pause is never read as running on any instance.
 */
function assertResumable(row: ScheduleRow, changes: ScheduleChanges): void {
  if (row.paused_reason === "instance_removed" && changes.instanceId === undefined) {
    throw new ScheduleError("pick an instance or Any to resume this routine", 409);
  }
}

/**
 * The changes a request or tool call names: `cron` or `window` for a new
 * timing, `description`, `instruction`, `paused`, and `instance_id`. A field
 * it leaves out is left out of the changes.
 */
export function scheduleChanges(input: RoutineChangeInput): ScheduleChanges {
  const timed = input.cron !== undefined || input.window !== undefined;
  return {
    ...(timed ? { when: { cron: input.cron ?? null, window: input.window ?? null } } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.instruction !== undefined ? { instruction: input.instruction } : {}),
    ...(input.paused !== undefined ? { paused: input.paused } : {}),
    ...(input.instance_id !== undefined ? { instanceId: input.instance_id } : {}),
  };
}

/**
 * A routine's definition after `changes`, each changed field validated. A field
 * `changes` leaves out keeps `before`'s value; with no `before`, the routine is
 * new, so its timing, description, and instruction are required and it starts
 * unpaused unless `changes` pauses it.
 */
export function changedFields(
  before: ScheduleDefinition | null,
  changes: ScheduleChanges,
): ScheduleFields {
  return {
    timing:
      changes.when === undefined && before
        ? rowTiming(before)
        : validateTiming(changes.when ?? {}),
    description:
      changes.description === undefined && before
        ? before.description
        : validateScheduleDescription(changes.description),
    instruction:
      changes.instruction === undefined && before
        ? before.instruction
        : validateInstruction(changes.instruction),
    paused: changes.paused ?? before?.paused ?? false,
  };
}

function scheduleInstant(value: string): number | null {
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}
