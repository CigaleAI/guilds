import type { AgentBrief } from "./agents";

/**
 * Shapes of the orchestrator's JSON API for routines, as the app reads them. Timestamps are
 * ISO-8601 in UTC.
 */

/** A daily random wake window, in local time of its time zone. */
export type WakeWindow = { timezone: string; start: string; end: string; max_wakes: number };

/** A routine: wakes its agent on a UTC cron expression or within a daily window. */
export type Schedule = {
  id: string;
  agent_id: string;
  cron: string | null;
  window: WakeWindow | null;
  /** The timing in words, such as "Every hour at :35". */
  label: string;
  /** The routine's description, or the first line of its instruction. */
  description: string;
  instruction: string;
  instruction_hash: string;
  paused: boolean;
  /** The instance the routine runs on; null runs it on any. */
  instance_id: string | null;
  /** That instance's ordinal; null for any. */
  instance_ordinal: number | null;
  /** Set while the routine is paused because its instance was removed. */
  paused_reason: "instance_removed" | null;
  /** The instance whose removal last paused the routine. */
  paused_instance_id: string | null;
  /** False while the guild holds automatic wake-ups. */
  guild_routines_enabled?: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  created_at: string;
  updated_at: string;
};

/** A routine's text and the instance it runs on (null for any). */
type ScheduleInputFields = { description: string; instruction: string; instance_id: string | null };

/** A new routine: exactly one of `cron` (UTC) or `window`. */
export type ScheduleInput =
  ({ cron: string } & ScheduleInputFields) | ({ window: WakeWindow } & ScheduleInputFields);

/** A routine's new timing, description, instruction and instance. */
export type ScheduleUpdate = { scheduleId: string; input: ScheduleInput };

/**
 * A routine paused or resumed; `instanceId`, when given, is the instance it resumes on (null for
 * any), which a routine paused by its instance's removal needs.
 */
export type SchedulePause = { scheduleId: string; paused: boolean; instanceId?: string | null };

/** A routine paused or resumed, with the agent it wakes. */
export type GuildSchedulePause = SchedulePause & { agentId: string };

/** A routine's new instruction, with the agent it wakes. */
export type GuildScheduleInstruction = { agentId: string; scheduleId: string; instruction: string };

/** The routine to start one extra run of now. */
export type ScheduleTrigger = { agentId: string; scheduleId: string };

/** The run an accepted trigger started. */
export type TriggeredRun = { run_id: string };

/** A routine with the agent it wakes, as a guild lists them. */
export type GuildSchedule = Schedule & { agent: AgentBrief };
