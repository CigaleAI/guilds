import type { InferSelectModel } from "drizzle-orm";
import { type Queryable, stamp } from "./pg.js";
import { fileChanges, messages, runs, type HarnessMessageMetadata, type ToolCall } from "./schema/index.js";

type Run = InferSelectModel<typeof runs>;
type Message = InferSelectModel<typeof messages>;

export type GuildActivityRunRow = Pick<
  Run,
  | "id"
  | "agent_id"
  | "kind"
  | "status"
  | "errors"
  | "metadata"
  | "schedule_id"
  | "group_chat_through_seq"
  | "created_at"
  | "updated_at"
  | "started_by_user_id"
> & {
  wake_seq: number | null;
  previous_through_seq: number | null;
};

export type RunActivityStatsRow = Pick<Message, "run_id"> & {
  last_seq: number | null;
  first_at: string | null;
  last_at: string | null;
  cost_usd: number;
};

export type RunGroupDeliveryRow = Pick<Message, "run_id" | "metadata">;

export type RunGroupPostRow = Pick<Message, "run_id" | "seq" | "created_at"> & {
  content: string | null;
  call_id: string | null;
};

export type RunActivityStepRow = Pick<Message, "run_id" | "seq" | "created_at"> & {
  role: "assistant" | "tool";
  /** An assistant step's calls; null for a tool result or a step that made none. */
  tool_calls: ToolCall[] | null;
  text: string | null;
  tool_call_id: string | null;
  error: string | null;
  duration_ms: number | null;
  /** The harness the step is marked as, a subscription agent's harness's message or result; null for any other. */
  from_harness: HarnessMessageMetadata["from_harness"] | null;
};

export type RunOpeningRow = Pick<Message, "run_id"> & {
  text: string | null;
};

export type GuildToolCallStatRow = {
  tool_name: string;
  agent_id: string | null;
  calls: number;
  errors: number;
  median_ms: number | null;
  last_at: string | null;
};

export type GuildToolCallRow = Pick<Message, "id" | "run_id" | "seq" | "created_at"> &
  Pick<Run, "agent_id"> & {
    call_id: string | null;
    error: string | null;
    duration_ms: number | null;
    arguments: string | null;
  };

export type RunFileChangeRow = Pick<
  InferSelectModel<typeof fileChanges>,
  "run_id" | "display_path" | "operation" | "tool_name" | "tool_call_id" | "created_at"
>;

export type GuildToolCallPage = {
  since: Date;
  until: Date;
  errorsOnly: boolean;
  before: { at: Date; id: number } | null;
  limit: number;
};

// A tool result's duration when it recorded one as a number, as a float8 so the driver reads a number.
const TOOL_DURATION = `CASE WHEN jsonb_typeof(m.metadata->'duration_ms') = 'number'
  THEN (m.metadata->>'duration_ms')::float8 END`;

// A stored step's text: its string content, or the text parts of a content list.
const STEP_TEXT = `
  CASE jsonb_typeof(payload->'content')
    WHEN 'string' THEN left(payload->>'content', 2000)
    WHEN 'array' THEN left((
      SELECT string_agg(part->>'text', ' ')
      FROM jsonb_array_elements(payload->'content') AS part
      WHERE part->>'type' = 'text'
    ), 2000)
  END
`;

// Runs of a guild's agents active inside [since, until]. `previous_through_seq`
// is the group snapshot of the same agent's previous run of that kind.
export async function listGuildActivityRuns(
  pool: Queryable,
  guildId: string,
  since: Date,
  until: Date,
): Promise<GuildActivityRunRow[]> {
  const result = await pool.query<GuildActivityRunRow>(
    `SELECT * FROM (
       SELECT r.id, r.agent_id, r.kind, r.status, r.errors, r.metadata, r.schedule_id,
              r.group_chat_through_seq, r.created_at, r.updated_at,
              r.started_by_user_id, wm.seq AS wake_seq,
              LAG(r.group_chat_through_seq) OVER (
                PARTITION BY r.agent_id, r.kind ORDER BY r.created_at
              ) AS previous_through_seq
       FROM runs r
       JOIN agents a ON a.id = r.agent_id
       LEFT JOIN group_messages wm ON wm.id = r.wake_group_message_id
       WHERE a.guild_id = $1 AND r.created_at <= $3
     ) guild_runs
     WHERE created_at >= $2 OR updated_at >= $2
     ORDER BY created_at`,
    [guildId, stamp(since), stamp(until)],
  );
  return result.rows;
}

// Per-run step facts: the last step, the first and last step inside the
// window, and the cost of the steps inside it.
export async function listRunActivityStats(
  pool: Queryable,
  runIds: string[],
  since: Date,
): Promise<RunActivityStatsRow[]> {
  if (!runIds.length) {
    return [];
  }
  const result = await pool.query<RunActivityStatsRow>(
    `SELECT run_id,
            MAX(seq) AS last_seq,
            MIN(created_at) FILTER (WHERE created_at >= $2) AS first_at,
            MAX(created_at) AS last_at,
            COALESCE(SUM(cost_usd) FILTER (WHERE created_at >= $2), 0)::float8 AS cost_usd
     FROM messages
     WHERE run_id = ANY($1::text[])
     GROUP BY run_id`,
    [runIds, stamp(since)],
  );
  return result.rows;
}

// The group delivery row each group run opened with.
export async function listRunGroupDeliveries(
  pool: Queryable,
  runIds: string[],
): Promise<RunGroupDeliveryRow[]> {
  if (!runIds.length) {
    return [];
  }
  const result = await pool.query<RunGroupDeliveryRow>(
    `SELECT DISTINCT ON (run_id) run_id, metadata
     FROM messages
     WHERE run_id = ANY($1::text[]) AND metadata->>'source' = 'group_chat'
     ORDER BY run_id, seq`,
    [runIds],
  );
  return result.rows;
}

// `group_post` results, which carry the tool call id and the posted sequence.
export async function listRunGroupPosts(
  pool: Queryable,
  runIds: string[],
): Promise<RunGroupPostRow[]> {
  if (!runIds.length) {
    return [];
  }
  const result = await pool.query<RunGroupPostRow>(
    `SELECT run_id, seq, created_at, payload->>'content' AS content, metadata->>'tool_call_id' AS call_id
     FROM messages
     WHERE run_id = ANY($1::text[])
       AND payload->>'role' = 'tool'
       AND metadata->>'tool_name' = 'group_post'
     ORDER BY run_id, seq`,
    [runIds],
  );
  return result.rows;
}

// Assistant and tool steps inside the window: each assistant step's tool
// calls and text, and each tool result's call id, error, and duration.
export async function listRunActivitySteps(
  pool: Queryable,
  runIds: string[],
  since: Date,
): Promise<RunActivityStepRow[]> {
  if (!runIds.length) {
    return [];
  }
  const result = await pool.query<RunActivityStepRow>(
    `SELECT run_id, seq, created_at,
            payload->>'role' AS role,
            CASE WHEN payload->>'role' = 'assistant' THEN payload->'tool_calls' END AS tool_calls,
            CASE WHEN payload->>'role' = 'assistant' THEN ${STEP_TEXT} END AS text,
            metadata->>'tool_call_id' AS tool_call_id,
            metadata->>'error' AS error,
            ${TOOL_DURATION} AS duration_ms,
            metadata->>'from_harness' AS from_harness
     FROM messages m
     WHERE run_id = ANY($1::text[])
       AND created_at >= $2
       AND payload->>'role' IN ('assistant', 'tool')
     ORDER BY run_id, seq`,
    [runIds, stamp(since)],
  );
  return result.rows;
}

// The first user message inside the window of each run.
export async function listRunOpenings(
  pool: Queryable,
  runIds: string[],
  since: Date,
): Promise<RunOpeningRow[]> {
  if (!runIds.length) {
    return [];
  }
  const result = await pool.query<RunOpeningRow>(
    `SELECT DISTINCT ON (run_id) run_id, ${STEP_TEXT} AS text
     FROM messages
     WHERE run_id = ANY($1::text[])
       AND created_at >= $2
       AND payload->>'role' = 'user'
     ORDER BY run_id, seq`,
    [runIds, stamp(since)],
  );
  return result.rows;
}

// Per tool and agent, the guild's agent tool calls in a window: how many,
// how many failed, the median duration, and the last one. A row with a null
// agent_id holds the tool's totals over every agent. A call a subscription
// agent's harness made, marked from_harness, is of no guild tool. A call made
// under a name of `aliases` counts as one of the tool that name is mapped to.
export async function listGuildToolCallStats(
  pool: Queryable,
  guildId: string,
  window: Pick<GuildToolCallPage, "since" | "until">,
  aliases: ReadonlyMap<string, string>,
): Promise<GuildToolCallStatRow[]> {
  const result = await pool.query<GuildToolCallStatRow>(
    `SELECT tool_name, agent_id,
            COUNT(*)::int AS calls,
            (COUNT(*) FILTER (WHERE COALESCE(error, '') <> ''))::int AS errors,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS median_ms,
            MAX(created_at) AS last_at
     FROM (
       SELECT COALESCE($4::jsonb->>(m.metadata->>'tool_name'), m.metadata->>'tool_name') AS tool_name,
              r.agent_id, m.metadata->>'error' AS error, ${TOOL_DURATION} AS duration_ms, m.created_at
       FROM messages m
       JOIN runs r ON r.id = m.run_id
       JOIN agents a ON a.id = r.agent_id
       WHERE a.guild_id = $1 AND m.created_at >= $2 AND m.created_at <= $3
         AND m.payload->>'role' = 'tool' AND COALESCE(m.metadata->>'tool_name', '') <> ''
         AND m.metadata->>'from_harness' IS NULL
     ) calls
     GROUP BY GROUPING SETS ((tool_name, agent_id), (tool_name))`,
    [guildId, stamp(window.since), stamp(window.until), JSON.stringify(Object.fromEntries(aliases))],
  );
  return result.rows;
}

// One tool's calls, under any of its `names`, by the guild's agents in a window, newest first, with the
// arguments from the assistant step that made each call; a call a harness made
// is of no guild tool. `before` pages on (created_at, id).
export async function listGuildToolCalls(
  pool: Queryable,
  guildId: string,
  names: string[],
  page: GuildToolCallPage,
): Promise<GuildToolCallRow[]> {
  const result = await pool.query<GuildToolCallRow>(
    `SELECT m.id, m.run_id, m.seq, m.created_at, r.agent_id,
            m.metadata->>'tool_call_id' AS call_id,
            m.metadata->>'error' AS error,
            ${TOOL_DURATION} AS duration_ms,
            (SELECT call->'function'->>'arguments'
             FROM messages step, jsonb_array_elements(step.payload->'tool_calls') call
             WHERE step.run_id = m.run_id AND step.seq < m.seq
               AND step.payload->>'role' = 'assistant'
               AND call->>'id' = m.metadata->>'tool_call_id'
             ORDER BY step.seq DESC LIMIT 1) AS arguments
     FROM messages m
     JOIN runs r ON r.id = m.run_id
     JOIN agents a ON a.id = r.agent_id
     WHERE a.guild_id = $1 AND m.created_at >= $2 AND m.created_at <= $3
       AND m.payload->>'role' = 'tool' AND m.metadata->>'tool_name' = ANY($4::text[])
       AND m.metadata->>'from_harness' IS NULL
       AND (NOT $5 OR COALESCE(m.metadata->>'error', '') <> '')
       AND ($6::timestamptz IS NULL OR (m.created_at, m.id) < ($6::timestamptz, $7::bigint))
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT $8`,
    [
      guildId,
      stamp(page.since),
      stamp(page.until),
      names,
      page.errorsOnly,
      page.before ? stamp(page.before.at) : null,
      page.before?.id ?? null,
      page.limit,
    ],
  );
  return result.rows;
}

export async function listRunFileChanges(
  pool: Queryable,
  runIds: string[],
): Promise<RunFileChangeRow[]> {
  if (!runIds.length) {
    return [];
  }
  const result = await pool.query<RunFileChangeRow>(
    `SELECT run_id, display_path, operation, tool_name, tool_call_id, created_at
     FROM file_changes
     WHERE run_id = ANY($1::text[])
     ORDER BY created_at, id`,
    [runIds],
  );
  return result.rows;
}
