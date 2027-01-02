import type { InferSelectModel } from "drizzle-orm";
import { InstanceNotReady, RowMissing, ScheduleOccurrenceTaken } from "./errors.js";
import type { InstanceId } from "../lib/instance-ids.js";
import { formatJsonb } from "./codecs.js";
import { pickColumns } from "./columns.js";
import { isUniqueViolation, type Queryable, stamp, withTransaction } from "./pg.js";
import { markScheduleFired, type PlannedWake } from "./schedules.js";
import { messages, runs, type MessageMetadata, type MessagePayload, type RunError, type RunMetadata, type RunScriptSnapshot, type SecretRef } from "./schema/index.js";
import { countTerminalFailure, incrementUsage, messageCostUsd } from "./usage.js";

/** What a run listing filters on; every field left out matches every run. */
export type RunHeaderFilter = {
  kind?: string | undefined;
  status?: string | undefined;
  agentPromptHash?: string | undefined;
  scheduleId?: string | undefined;
  errorOnly?: boolean | undefined;
  limit: number;
  offset?: number | undefined;
};

type Run = InferSelectModel<typeof runs>;

export type RunBaseRow = Pick<
  Run,
  | "id"
  | "agent_id"
  | "status"
  | "errors"
  | "created_at"
  | "updated_at"
  | "system_prompt_hash"
  | "agent_prompt_hash"
  | "memory_prompt_hash"
  | "metadata"
  | "kind"
  | "group_chat_through_seq"
  | "instance_id"
  | "instance_ordinal"
>;

export type ActiveRunRow = RunBaseRow & Pick<Run, "config_snapshot">;

export type RunRow = ActiveRunRow & Pick<Run, "schedule_id">;

export type RunHeaderRow = RunBaseRow & Pick<Run, "schedule_id">;

const RUN_SUMMARY_KEYS = [
  "id",
  "agent_id",
  "status",
  "errors",
  "created_at",
  "updated_at",
  "system_prompt_hash",
  "agent_prompt_hash",
  "memory_prompt_hash",
  "metadata",
  "kind",
  "group_chat_through_seq",
  "schedule_id",
  "instance_id",
  "instance_ordinal",
] as const;

/** A run without its config snapshot, with its whole metadata. */
export type RunSummaryRow = Pick<Run, (typeof RUN_SUMMARY_KEYS)[number]>;

export type MessageRow = InferSelectModel<typeof messages>;

/** A message a run stores, and the metadata stored beside it. */
export type RunMessage = [MessagePayload, MessageMetadata];

export type NewDirectRun = {
  runId: string;
  agentId: string;
  /** The instance the run belongs to: a `ready` instance of `agentId`. */
  instanceId: InstanceId;
  configSnapshot: Run["config_snapshot"];
  systemContent: string;
  promptContent: string;
  userContent: string | null;
  systemPromptHash: string;
  agentPromptHash: string;
  memoryPromptHash: string;
  runMetadata?: Run["metadata"] | undefined;
  userMetadata?: MessageMetadata | undefined;
  startedByUserId?: string | null | undefined;
};

export type NewGroupRun = {
  runId: string;
  agentId: string;
  /** The instance the run belongs to: a `ready` instance of `agentId`. */
  instanceId: InstanceId;
  configSnapshot: Run["config_snapshot"];
  systemContent: string;
  promptContent: string;
  projected: RunMessage[];
  throughSeq: number;
  systemPromptHash: string;
  agentPromptHash: string;
  memoryPromptHash: string;
  runMetadata?: Run["metadata"] | undefined;
  wakeGroupMessageId?: number | null | undefined;
};

/** A group run whose delivery is done: the run, its agent, and the seq it delivered through. */
export type GroupDelivery = Pick<Run, "id" | "agent_id"> & {
  group_chat_through_seq: NonNullable<Run["group_chat_through_seq"]>;
};

export type NewScheduleRun = {
  runId: string;
  agentId: string;
  /** The instance the run belongs to: a `ready` instance of `agentId`. */
  instanceId: InstanceId;
  configSnapshot: Run["config_snapshot"];
  systemContent: string;
  promptContent: string;
  projected: RunMessage[];
  systemPromptHash: string;
  agentPromptHash: string;
  memoryPromptHash: string;
  scheduleId?: string | null | undefined;
  runMetadata?: Run["metadata"] | undefined;
  /** The occurrence a scheduler's run is for, and the schedule's next wake-up; a manual trigger has none. */
  occurrence?: ScheduleOccurrence | undefined;
};

/**
 * The occurrence of a routine a run is for: the due time it was planned at, when it fired, and
 * the wake-up after it. The run's insert and the schedule's advance commit together.
 */
export type ScheduleOccurrence = { scheduledFor: Date; firedAt: Date; next: PlannedWake };

/** A run of any kind and the messages it opens with. */
export type NewRun = {
  runId: string;
  agentId: string;
  /** The instance the run belongs to: a `ready` instance of `agentId`. */
  instanceId: InstanceId;
  kind: string;
  configSnapshot: Run["config_snapshot"];
  systemContent: string;
  promptContent: string;
  opening: RunMessage[];
  systemPromptHash: string;
  agentPromptHash: string;
  memoryPromptHash: string;
  groupChatThroughSeq?: number | null | undefined;
  scheduleId?: string | null | undefined;
  /** The routine occurrence the run is for, unique per schedule. */
  scheduledFor?: Date | null | undefined;
  runMetadata?: Run["metadata"] | undefined;
  wakeGroupMessageId?: number | null | undefined;
  startedByUserId?: string | null | undefined;
};

export type NewMessage = {
  runId: string;
  seq: number;
  payload: MessagePayload;
  metadata: MessageMetadata;
};

type RoutineRunStatsQueryRow = RunHeaderRow & {
  schedule_id: NonNullable<Run["schedule_id"]>;
  run_count: number;
};

// The columns a run header reads: no config snapshot, and only the metadata keys a header shows.
const RUN_HEADER_COLUMNS = `id, agent_id, kind, status, errors, created_at, updated_at,
       system_prompt_hash, agent_prompt_hash, memory_prompt_hash, group_chat_through_seq, schedule_id,
       instance_id, instance_ordinal,
       jsonb_strip_nulls(jsonb_build_object('instruction_hash', metadata->'instruction_hash', 'prompt_source', metadata->'prompt_source')) AS metadata`;

const RUN_HEADER_EQUALS: Array<[keyof RunHeaderFilter, string]> = [
  ["kind", "kind"],
  ["status", "status"],
  ["agentPromptHash", "agent_prompt_hash"],
  ["scheduleId", "schedule_id"],
];

function runHeaderConditions(filter: RunHeaderFilter, values: unknown[]): string[] {
  const conditions: string[] = [];
  for (const [key, column] of RUN_HEADER_EQUALS) {
    if (filter[key]) {
      values.push(filter[key]);
      conditions.push(`${column} = $${values.length}`);
    }
  }
  if (filter.errorOnly) {
    conditions.push("jsonb_typeof(errors) = 'array' AND jsonb_array_length(errors) > 0");
  }
  return conditions;
}

/** How many active runs each instance of the agent has, by instance id; an instance with none is absent. */
export async function countActiveRunsByInstance(pool: Queryable, agentId: string): Promise<Map<string, number>> {
  const result = await pool.query<{ instance_id: string; count: number }>(
    `SELECT instance_id, count(*)::int AS count
     FROM runs
     WHERE agent_id = $1 AND status = 'active' AND instance_id IS NOT NULL
     GROUP BY instance_id`,
    [agentId],
  );
  return new Map(result.rows.map((row) => [row.instance_id, row.count]));
}

export async function listActiveRuns(pool: Queryable): Promise<ActiveRunRow[]> {
  const result = await pool.query<ActiveRunRow>(
    `SELECT id, agent_id, status, config_snapshot, errors,
            created_at, updated_at,
            system_prompt_hash, agent_prompt_hash, memory_prompt_hash,
            metadata, kind, group_chat_through_seq, instance_id, instance_ordinal
     FROM runs
     WHERE status = 'active'
     ORDER BY created_at`,
  );
  return result.rows;
}

export async function listRuns(pool: Queryable, agentId: string): Promise<RunRow[]> {
  const result = await pool.query<RunRow>(
    `SELECT id, agent_id, status, config_snapshot, errors,
            created_at, updated_at,
            system_prompt_hash, agent_prompt_hash, memory_prompt_hash,
            metadata, kind, group_chat_through_seq, schedule_id, instance_id, instance_ordinal
     FROM runs WHERE agent_id = $1 ORDER BY updated_at DESC`,
    [agentId],
  );
  return result.rows;
}

/** One agent's runs in the order of `listRuns`, read without their config snapshots. */
export async function listRunSummaries(pool: Queryable, agentId: string): Promise<RunSummaryRow[]> {
  const result = await pool.query<RunSummaryRow>(
    `SELECT ${pickColumns(runs, RUN_SUMMARY_KEYS)}
     FROM runs WHERE agent_id = $1 ORDER BY updated_at DESC`,
    [agentId],
  );
  return result.rows;
}

/** One agent's runs, newest first: header columns only, filtered and paged in SQL. */
export async function listRunHeaders(
  pool: Queryable,
  agentId: string,
  filter: RunHeaderFilter,
): Promise<RunHeaderRow[]> {
  const values: unknown[] = [agentId];
  const conditions = ["agent_id = $1", ...runHeaderConditions(filter, values)];
  values.push(filter.limit, filter.offset ?? 0);
  const result = await pool.query<RunHeaderRow>(
    `SELECT ${RUN_HEADER_COLUMNS}
     FROM runs WHERE ${conditions.join(" AND ")}
     ORDER BY updated_at DESC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values,
  );
  return result.rows;
}

/** Each routine's run count and latest run header, keyed by schedule id. */
export async function routineRunStats(
  pool: Queryable,
  scheduleIds: string[],
): Promise<Map<string, { count: number; latest: RoutineRunStatsQueryRow }>> {
  if (!scheduleIds.length) {
    return new Map();
  }
  const result = await pool.query<RoutineRunStatsQueryRow>(
    `SELECT DISTINCT ON (schedule_id) ${RUN_HEADER_COLUMNS},
            COUNT(*) OVER (PARTITION BY schedule_id)::int AS run_count
     FROM runs WHERE schedule_id = ANY($1::text[])
     ORDER BY schedule_id, created_at DESC`,
    [scheduleIds],
  );
  return new Map(
    result.rows.map((row) => [row.schedule_id, { count: row.run_count, latest: row }]),
  );
}

export async function getRun(pool: Queryable, runId: string): Promise<RunRow | null> {
  const result = await pool.query<RunRow>(
    `SELECT id, agent_id, status, config_snapshot, errors,
            created_at, updated_at,
            system_prompt_hash, agent_prompt_hash, memory_prompt_hash,
            metadata, kind, group_chat_through_seq, schedule_id, instance_id, instance_ordinal
     FROM runs WHERE id = $1`,
    [runId],
  );
  return result.rows[0] ?? null;
}

export async function insertRun(pool: Queryable, run: NewRun, now: Date): Promise<void> {
  const systemMetadata: MessageMetadata = { source: "system" };
  if (run.runMetadata?.prompt_source) {
    systemMetadata.prompt_source = run.runMetadata.prompt_source;
  }
  const rows: RunMessage[] = [
    [{ role: "system", content: run.systemContent }, systemMetadata],
    ...run.opening,
  ];
  await withTransaction(pool, async (client) => {
    // The instance is locked against a removal until the run is in: only a ready one takes a run.
    const instance = await client.query<{ ordinal: number }>(
      `SELECT ordinal FROM agent_instances WHERE agent_id = $1 AND id = $2 AND state = 'ready' FOR SHARE`,
      [run.agentId, run.instanceId],
    );
    const ordinal = instance.rows[0]?.ordinal;
    if (ordinal === undefined) {
      throw new InstanceNotReady(run.instanceId);
    }
    await client.query(
      `INSERT INTO runs (
         id, agent_id, org_id, status, config_snapshot, created_at, updated_at,
         system_prompt_hash, agent_prompt_hash, memory_prompt_hash,
         kind, group_chat_through_seq, metadata, schedule_id,
         wake_group_message_id, started_by_user_id, instance_id, instance_ordinal, scheduled_for
       )
       VALUES (
         $1, $2,
         (SELECT p.org_id FROM agents a JOIN guilds p ON p.id = a.guild_id WHERE a.id = $2),
         'active', $3::jsonb, $4, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15, $16
       )`,
      [
        run.runId,
        run.agentId,
        formatJsonb(run.configSnapshot),
        stamp(now),
        run.systemPromptHash,
        run.agentPromptHash,
        run.memoryPromptHash,
        run.kind,
        run.groupChatThroughSeq ?? null,
        formatJsonb(run.runMetadata ?? {}),
        run.scheduleId ?? null,
        run.wakeGroupMessageId ?? null,
        run.startedByUserId ?? null,
        run.instanceId,
        ordinal,
        run.scheduledFor ? stamp(run.scheduledFor) : null,
      ],
    );
    for (const [seq, [payload, metadata]] of rows.entries()) {
      await client.query(
        `INSERT INTO messages (run_id, seq, payload, metadata, created_at, cost_usd)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6)`,
        [
          run.runId,
          seq,
          formatJsonb(payload),
          formatJsonb(metadata),
          stamp(now),
          messageCostUsd(metadata),
        ],
      );
    }
    await linkPromptObjectives(client, run, now);
  });
}

/** Links a run that starts with objectives in its prompt to each of them. */
async function linkPromptObjectives(client: Queryable, run: Pick<NewRun, "runId" | "runMetadata">, now: Date): Promise<void> {
  const objectiveIds = (run.runMetadata?.objective_context ?? []).map((objective) => objective.id);
  if (objectiveIds.length === 0) {
    return;
  }
  await client.query(
    `INSERT INTO objective_runs (objective_id, run_id, linked_at)
     SELECT o.id, $1, $3 FROM objectives o WHERE o.id = ANY($2::text[])
     ON CONFLICT (objective_id, run_id) DO NOTHING`,
    [run.runId, objectiveIds, stamp(now)],
  );
}

export async function createRun(pool: Queryable, run: NewDirectRun, now: Date): Promise<void> {
  const opening: RunMessage[] = [];
  if (run.userContent !== null) {
    opening.push([
      { role: "user", content: run.userContent },
      { generation: 1, source: "ui", ...(run.userMetadata ?? {}) },
    ]);
  }
  await insertRun(
    pool,
    {
      runId: run.runId,
      agentId: run.agentId,
      instanceId: run.instanceId,
      kind: "direct",
      configSnapshot: run.configSnapshot,
      systemContent: run.systemContent,
      promptContent: run.promptContent,
      opening,
      systemPromptHash: run.systemPromptHash,
      agentPromptHash: run.agentPromptHash,
      memoryPromptHash: run.memoryPromptHash,
      startedByUserId: run.startedByUserId ?? null,
      ...(run.runMetadata ? { runMetadata: run.runMetadata } : {}),
    },
    now,
  );
}

export async function createGroupRun(pool: Queryable, run: NewGroupRun, now: Date): Promise<void> {
  await insertRun(
    pool,
    {
      runId: run.runId,
      agentId: run.agentId,
      instanceId: run.instanceId,
      kind: "group",
      configSnapshot: run.configSnapshot,
      systemContent: run.systemContent,
      promptContent: run.promptContent,
      opening: run.projected,
      systemPromptHash: run.systemPromptHash,
      agentPromptHash: run.agentPromptHash,
      memoryPromptHash: run.memoryPromptHash,
      groupChatThroughSeq: run.throughSeq,
      runMetadata: run.runMetadata,
      wakeGroupMessageId: run.wakeGroupMessageId,
    },
    now,
  );
}

export async function createScheduleRun(
  pool: Queryable,
  run: NewScheduleRun,
  now: Date,
): Promise<void> {
  const { occurrence } = run;
  if (!occurrence) {
    await insertScheduleRun(pool, run, now);
    return;
  }
  // The occurrence's run and the schedule's advance commit together, so a restart between them
  // cannot fire the occurrence again, and a second insert for it is refused by the unique index.
  try {
    await withTransaction(pool, async (client) => {
      await insertScheduleRun(client, run, now);
      if (run.scheduleId) {
        await markScheduleFired(client, run.scheduleId, occurrence.firedAt, occurrence.next);
      }
    });
  } catch (error) {
    if (isUniqueViolation(error) && error.constraint === "runs_schedule_occurrence") {
      throw new ScheduleOccurrenceTaken(run.scheduleId ?? "");
    }
    throw error;
  }
}

async function insertScheduleRun(pool: Queryable, run: NewScheduleRun, now: Date): Promise<void> {
  await insertRun(
    pool,
    {
      runId: run.runId,
      agentId: run.agentId,
      instanceId: run.instanceId,
      kind: "schedule",
      configSnapshot: run.configSnapshot,
      systemContent: run.systemContent,
      promptContent: run.promptContent,
      opening: run.projected,
      systemPromptHash: run.systemPromptHash,
      agentPromptHash: run.agentPromptHash,
      memoryPromptHash: run.memoryPromptHash,
      scheduleId: run.scheduleId,
      scheduledFor: run.occurrence?.scheduledFor ?? null,
      runMetadata: run.runMetadata,
    },
    now,
  );
}

export async function insertMessage(
  pool: Queryable,
  message: NewMessage,
  now: Date,
): Promise<MessageRow> {
  return withTransaction(pool, async (client) => {
    const result = await client.query<MessageRow>(
      `INSERT INTO messages (run_id, seq, payload, metadata, created_at, cost_usd)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6)
       RETURNING id, run_id, seq, payload, metadata, created_at, cost_usd`,
      [
        message.runId,
        message.seq,
        formatJsonb(message.payload),
        formatJsonb(message.metadata),
        stamp(now),
        messageCostUsd(message.metadata),
      ],
    );
    const row = result.rows[0] ?? null;
    if (!row) {
      throw new RowMissing("message insert failed");
    }
    await client.query(`UPDATE runs SET updated_at = $2 WHERE id = $1`, [
      message.runId,
      stamp(now),
    ]);
    await incrementUsage(client, message.runId, message.metadata, now);
    return row;
  });
}

export async function nextSeq(pool: Queryable, runId: string): Promise<number> {
  const result = await pool.query<{ value: number }>(
    `SELECT COALESCE(MAX(seq), -1) + 1 AS value FROM messages WHERE run_id = $1`,
    [runId],
  );
  return result.rows[0]?.value ?? 0;
}

export async function nextGeneration(pool: Queryable, runId: string): Promise<number> {
  const result = await pool.query<{ value: number }>(
    `SELECT COALESCE(MAX((metadata->>'generation')::int), 0) + 1 AS value
     FROM messages WHERE run_id = $1`,
    [runId],
  );
  return result.rows[0]?.value ?? 1;
}

export async function listMessages(pool: Queryable, runId: string): Promise<MessageRow[]> {
  const result = await pool.query<MessageRow>(
    `SELECT id, run_id, seq, payload, metadata, created_at, cost_usd
     FROM messages WHERE run_id = $1 ORDER BY seq`,
    [runId],
  );
  return result.rows;
}

export async function listPayloads(pool: Queryable, runId: string): Promise<MessagePayload[]> {
  return (await listMessages(pool, runId)).map((row) => row.payload);
}

export async function appendRunError(
  pool: Queryable,
  runId: string,
  entry: RunError,
  now: Date,
): Promise<RunError[]> {
  const result = await pool.query<Pick<Run, "errors">>(
    `UPDATE runs
     SET errors = errors || $2::jsonb, updated_at = $3
     WHERE id = $1
     RETURNING errors`,
    [runId, formatJsonb([entry]), stamp(now)],
  );
  return result.rows[0]?.errors ?? [];
}

/** The Memory versions a run keeps in `metadata.memory`; none for a run that keeps none or is gone. */
export async function getRunMemoryState(pool: Queryable, runId: string): Promise<NonNullable<RunMetadata["memory"]>> {
  const result = await pool.query<{ memory: RunMetadata["memory"] | null }>(
    "SELECT metadata->'memory' AS memory FROM runs WHERE id = $1",
    [runId],
  );
  return result.rows[0]?.memory ?? {};
}

export async function mergeRunMetadata(
  pool: Queryable,
  runId: string,
  extra: RunMetadata,
  now: Date,
): Promise<void> {
  await pool.query(
    `UPDATE runs
     SET metadata = metadata || $2::jsonb, updated_at = $3
     WHERE id = $1`,
    [runId, formatJsonb(extra), stamp(now)],
  );
}

/** Completes the run, and counts it in its guild's daily usage when it ended in failure. */
export async function completeRun(pool: Queryable, runId: string, now: Date): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query(`UPDATE runs SET status = 'completed', updated_at = $2 WHERE id = $1`, [
      runId,
      stamp(now),
    ]);
    await countTerminalFailure(client, runId, now);
  });
}

export async function reopenRun(pool: Queryable, runId: string, now: Date): Promise<void> {
  await pool.query(
    `UPDATE runs
     SET status = 'active',
         metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
         updated_at = $3
     WHERE id = $1 AND status = 'completed' AND instance_id IS NOT NULL`,
    [runId, formatJsonb({ resumed_at: now.toISOString() }), stamp(now)],
  );
}

/**
 * Sets a completed run active for its wake-up generation `generation`, recorded as
 * `metadata.wake_reopened_generation`, without stamping `resumed_at`, so the run does not start
 * taking operator messages; false when the run was not completed.
 */
export async function reopenForWake(
  pool: Queryable,
  runId: string,
  generation: number,
  now: Date,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE runs
     SET status = 'active', metadata = metadata || $2::jsonb, updated_at = $3
     WHERE id = $1 AND status = 'completed' AND instance_id IS NOT NULL`,
    [runId, formatJsonb({ wake_reopened_generation: generation }), stamp(now)],
  );
  return Boolean(result.rowCount);
}

/**
 * Completes a group run and moves its agent's delivered mark, and counts the run in its guild's
 * daily usage when it ended in failure.
 */
export async function completeGroupDelivery(
  pool: Queryable,
  delivery: GroupDelivery,
  now: Date,
): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query(`UPDATE runs SET status = 'completed', updated_at = $2 WHERE id = $1`, [
      delivery.id,
      stamp(now),
    ]);
    await countTerminalFailure(client, delivery.id, now);
    await client.query(
      `UPDATE agents
       SET group_chat_delivered_through = GREATEST(group_chat_delivered_through, $2)
       WHERE id = $1`,
      [delivery.agent_id, delivery.group_chat_through_seq],
    );
  });
}

export async function updateRunSecrets(
  pool: Queryable,
  runId: string,
  secrets: SecretRef[],
  now: Date,
): Promise<void> {
  await pool.query(
    `UPDATE runs
     SET config_snapshot = jsonb_set(config_snapshot, '{secrets}', $2::jsonb),
         updated_at = $3
     WHERE id = $1`,
    [runId, formatJsonb(secrets), stamp(now)],
  );
}

export async function updateRunScripts(
  pool: Queryable,
  runId: string,
  scripts: RunScriptSnapshot[],
  now: Date,
): Promise<void> {
  await pool.query(
    `UPDATE runs
     SET config_snapshot = jsonb_set(config_snapshot, '{scripts}', $2::jsonb),
         updated_at = $3
     WHERE id = $1`,
    [runId, formatJsonb(scripts), stamp(now)],
  );
}
