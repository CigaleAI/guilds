import type { InferSelectModel } from "drizzle-orm";
import { withoutOpenBlockingIssue } from "./blocking-issues.js";
import { tableColumns } from "./columns.js";
import { RowMissing } from "./errors.js";
import { formatJsonb } from "./codecs.js";
import { type Queryable, stamp } from "./pg.js";
import { agents, guilds, schedules, type WakeWindow } from "./schema/index.js";

type Schedule = InferSelectModel<typeof schedules>;
type Agent = InferSelectModel<typeof agents>;

/** When a routine wakes: a UTC cron expression, or a daily random window. */
export type ScheduleTiming = { cron: string; window: null } | { cron: null; window: WakeWindow };

/** A planned wake-up plus how many wake-ups already fired in its window. */
export type PlannedWake = { at: Date; windowFires: number };

/** A routine's timing columns: a cron expression or a wake window, never both. */
export type ScheduleTimingColumns =
  | { cron: NonNullable<Schedule["cron"]>; wake_window: null }
  | { cron: null; wake_window: NonNullable<Schedule["wake_window"]> };

export type ScheduleDefinition = ScheduleTimingColumns &
  Pick<Schedule, "description" | "instruction" | "paused">;

/** A routine, with the ordinal of the instance it is pinned to; null when it runs on any. */
export type ScheduleRow = Omit<Schedule, keyof ScheduleDefinition> &
  ScheduleDefinition & { instance_ordinal: number | null };

export type AgentScheduleRow = ScheduleRow & {
  guild_routines_enabled: InferSelectModel<typeof guilds>["routines_enabled"];
};

export type GuildScheduleRow = AgentScheduleRow & {
  agent_name: Agent["name"];
  avatar_shape: Agent["avatar_shape"] | null;
  avatar_color: Agent["avatar_color"] | null;
};

export type NewSchedule = {
  scheduleId: string;
  agentId: string;
  timing: ScheduleTiming;
  description: string;
  instruction: string;
  wake: PlannedWake;
  paused?: boolean;
  /** The instance it is pinned to; null or absent runs it on any. */
  instanceId?: string | null;
};

/** A routine, by its agent and its id. */
export type ScheduleKey = {
  agentId: string;
  scheduleId: string;
};

/** A routine's definition, validated. */
export type ScheduleFields = {
  timing: ScheduleTiming;
  description: string;
  instruction: string;
  paused: boolean;
};

/**
 * A routine's new definition, the instance it is pinned to (null for any), and its next wake-up;
 * a null `wake` keeps the planned one.
 */
export type ScheduleUpdate = ScheduleFields & {
  instanceId: string | null;
  wake: PlannedWake | null;
};

/** The ordinal of the instance the routine `table` names is pinned to, as `instance_ordinal`. */
function instanceOrdinal(table: string): string {
  return `(SELECT i.ordinal FROM agent_instances i WHERE i.id = ${table}.instance_id) AS instance_ordinal`;
}

const SCHEDULE_COLUMNS = `${tableColumns(schedules)}, ${instanceOrdinal("schedules")}`;

/** One routine, locked for the rest of the transaction `db` runs; null when the agent has none such. */
export async function lockSchedule(db: Queryable, key: ScheduleKey): Promise<ScheduleRow | null> {
  const result = await db.query<ScheduleRow>(
    `SELECT ${SCHEDULE_COLUMNS} FROM schedules WHERE id = $1 AND agent_id = $2 FOR UPDATE`,
    [key.scheduleId, key.agentId],
  );
  return result.rows[0] ?? null;
}

export async function insertSchedule(
  pool: Queryable,
  schedule: NewSchedule,
  now: Date,
): Promise<ScheduleRow> {
  const paused = schedule.paused ?? false;
  const result = await pool.query<ScheduleRow>(
    `INSERT INTO schedules (
       id, agent_id, cron, wake_window, description, instruction, next_run_at, window_fires,
       paused, instance_id, created_at, updated_at
     ) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $11, $10, $10)
     RETURNING ${SCHEDULE_COLUMNS}`,
    [
      schedule.scheduleId,
      schedule.agentId,
      schedule.timing.cron,
      schedule.timing.window ? formatJsonb(schedule.timing.window) : null,
      schedule.description,
      schedule.instruction,
      stamp(schedule.wake.at),
      schedule.wake.windowFires,
      paused,
      stamp(now),
      schedule.instanceId ?? null,
    ],
  );
  const row = result.rows[0] ?? null;
  if (!row) {
    throw new RowMissing("schedule insert failed");
  }
  return row;
}

export async function listSchedules(pool: Queryable, agentId: string): Promise<AgentScheduleRow[]> {
  const result = await pool.query<AgentScheduleRow>(
    `SELECT ${tableColumns(schedules, "s")}, ${instanceOrdinal("s")},
            g.routines_enabled AS guild_routines_enabled
     FROM schedules s
     JOIN agents a ON a.id = s.agent_id
     JOIN guilds g ON g.id = a.guild_id
     WHERE s.agent_id = $1
     ORDER BY s.created_at`,
    [agentId],
  );
  return result.rows;
}

/** One routine of the agent, with whether its guild's routines are on; null when the agent has none such. */
export async function getAgentSchedule(
  pool: Queryable,
  agentId: string,
  scheduleId: string,
): Promise<AgentScheduleRow | null> {
  const result = await pool.query<AgentScheduleRow>(
    `SELECT ${tableColumns(schedules, "s")}, ${instanceOrdinal("s")},
            g.routines_enabled AS guild_routines_enabled
     FROM schedules s
     JOIN agents a ON a.id = s.agent_id
     JOIN guilds g ON g.id = a.guild_id
     WHERE s.id = $1 AND s.agent_id = $2`,
    [scheduleId, agentId],
  );
  return result.rows[0] ?? null;
}

export async function listSchedulesForGuild(
  pool: Queryable,
  guildId: string,
): Promise<GuildScheduleRow[]> {
  const result = await pool.query<GuildScheduleRow>(
    `SELECT ${tableColumns(schedules, "s")}, ${instanceOrdinal("s")},
            a.name AS agent_name, a.avatar_shape, a.avatar_color,
            g.routines_enabled AS guild_routines_enabled
     FROM schedules s
     JOIN agents a ON a.id = s.agent_id
     JOIN guilds g ON g.id = a.guild_id
     WHERE a.guild_id = $1
     ORDER BY a.created_at, s.created_at`,
    [guildId],
  );
  return result.rows;
}

export async function deleteSchedule(
  pool: Queryable,
  agentId: string,
  scheduleId: string,
): Promise<ScheduleRow | null> {
  const result = await pool.query<ScheduleRow>(
    `DELETE FROM schedules WHERE id = $1 AND agent_id = $2
     RETURNING ${SCHEDULE_COLUMNS}`,
    [scheduleId, agentId],
  );
  return result.rows[0] ?? null;
}

export async function getSchedule(
  pool: Queryable,
  agentId: string,
  scheduleId: string,
): Promise<ScheduleRow | null> {
  const result = await pool.query<ScheduleRow>(
    `SELECT ${SCHEDULE_COLUMNS}
     FROM schedules WHERE id = $1 AND agent_id = $2`,
    [scheduleId, agentId],
  );
  return result.rows[0] ?? null;
}

export async function pauseSchedule(
  pool: Queryable,
  key: ScheduleKey,
  now: Date,
): Promise<ScheduleRow | null> {
  const result = await pool.query<ScheduleRow>(
    `UPDATE schedules SET paused = true, updated_at = $3
     WHERE id = $1 AND agent_id = $2
     RETURNING ${SCHEDULE_COLUMNS}`,
    [key.scheduleId, key.agentId, stamp(now)],
  );
  return result.rows[0] ?? null;
}

/** Resumes a routine, which next wakes at `wake`, and clears why it was paused. */
export async function resumeSchedule(
  pool: Queryable,
  key: ScheduleKey,
  wake: PlannedWake,
  now: Date,
): Promise<ScheduleRow | null> {
  const result = await pool.query<ScheduleRow>(
    `UPDATE schedules SET paused = false, paused_reason = NULL, next_run_at = $3, window_fires = $4, updated_at = $5
     WHERE id = $1 AND agent_id = $2
     RETURNING ${SCHEDULE_COLUMNS}`,
    [key.scheduleId, key.agentId, stamp(wake.at), wake.windowFires, stamp(now)],
  );
  return result.rows[0] ?? null;
}

/** Replaces a routine's definition and pin; one left unpaused loses why it was paused. */
export async function updateSchedule(
  pool: Queryable,
  key: ScheduleKey,
  update: ScheduleUpdate,
  now: Date,
): Promise<ScheduleRow | null> {
  const result = await pool.query<ScheduleRow>(
    `UPDATE schedules
        SET cron = $3, wake_window = $4::jsonb, description = $5, instruction = $6, paused = $7,
            paused_reason = CASE WHEN $7 THEN paused_reason END, instance_id = $11,
            next_run_at = COALESCE($8, next_run_at), window_fires = COALESCE($9, window_fires),
            updated_at = $10
      WHERE id = $1 AND agent_id = $2
      RETURNING ${SCHEDULE_COLUMNS}`,
    [
      key.scheduleId,
      key.agentId,
      update.timing.cron,
      update.timing.window ? formatJsonb(update.timing.window) : null,
      update.description,
      update.instruction,
      update.paused,
      update.wake ? stamp(update.wake.at) : null,
      update.wake ? update.wake.windowFires : null,
      stamp(now),
      update.instanceId,
    ],
  );
  return result.rows[0] ?? null;
}

export async function setScheduleNextRun(
  pool: Queryable,
  scheduleId: string,
  wake: PlannedWake,
  now: Date,
): Promise<void> {
  await pool.query(
    `UPDATE schedules SET next_run_at = $2, window_fires = $3, updated_at = $4
     WHERE id = $1 AND paused = false`,
    [scheduleId, stamp(wake.at), wake.windowFires, stamp(now)],
  );
}

export async function listDueSchedules(pool: Queryable, now: Date): Promise<ScheduleRow[]> {
  const result = await pool.query<ScheduleRow>(
    `SELECT ${tableColumns(schedules, "s")}, ${instanceOrdinal("s")}
     FROM schedules s
     JOIN agents a ON a.id = s.agent_id
     JOIN guilds g ON g.id = a.guild_id
     WHERE s.next_run_at <= $1 AND s.paused = false AND g.routines_enabled
       AND ${withoutOpenBlockingIssue("a.id")}
     ORDER BY s.next_run_at`,
    [stamp(now)],
  );
  return result.rows;
}

export async function markScheduleFired(
  pool: Queryable,
  scheduleId: string,
  now: Date,
  wake: PlannedWake,
): Promise<void> {
  await pool.query(
    `UPDATE schedules SET last_run_at = $2, next_run_at = $3, window_fires = $4, updated_at = $2
     WHERE id = $1`,
    [scheduleId, stamp(now), stamp(wake.at), wake.windowFires],
  );
}

/** Records an extra run of the routine started at `now`; its next wake-up stays as planned. */
export async function markScheduleTriggered(pool: Queryable, scheduleId: string, now: Date): Promise<void> {
  await pool.query(`UPDATE schedules SET last_run_at = $2, updated_at = $2 WHERE id = $1`, [
    scheduleId,
    stamp(now),
  ]);
}
