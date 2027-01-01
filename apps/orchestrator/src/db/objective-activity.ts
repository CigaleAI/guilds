import type { InferSelectModel } from "drizzle-orm";
import { formatJsonb } from "./codecs.js";
import { tableColumns } from "./columns.js";
import type { GroupMessageRow } from "./group-chat.js";
import type { ObjectiveKey } from "./objectives.js";
import { type Queryable, stamp } from "./pg.js";
import { agents, groupMessages, objectiveActivity, objectiveRuns, objectives, runs } from "./schema/index.js";

type Activity = InferSelectModel<typeof objectiveActivity>;

/** An activity entry with whether the message it cites as its source is still in the guild's chat. */
export type ObjectiveActivityRow = Activity & { source_in_chat: boolean };

/** An activity entry about to be appended. */
export type NewObjectiveActivity = Omit<Activity, "created_at">;

/**
 * Where a page of rows ordered by time starts: after the row with `id` at the instant `at`. With no
 * `id`, the row it follows belongs to another list, and `sameInstant` says whether this list's rows
 * at `at` come after it.
 */
export type TimeBound = { at: string; id: string | null; sameInstant: boolean };

/** A page of an objective's activity or messages: the rows after `before` newest first, at most `limit`. */
export type TimePage = { before: TimeBound | null; limit: number };

/** The parameters a page's bound is read from, in the order `boundedBy` names them. */
function boundParameters(bound: TimeBound | null): [string | null, string | null, boolean] {
  return [bound?.at ?? null, bound?.id ?? null, bound?.sameInstant ?? false];
}

/** The condition that keeps the rows after a page's bound, read from three parameters starting at `first`. */
function boundedBy(time: string, id: string, first: number, idType: "text" | "bigint"): string {
  const [at, rowId, same] = [`$${first}::timestamptz`, `$${first + 1}::${idType}`, `$${first + 2}::boolean`];
  return `(${at} IS NULL OR ${time} < ${at}
    OR (${time} = ${at} AND (CASE WHEN ${rowId} IS NULL THEN ${same} ELSE ${id} < ${rowId} END)))`;
}

const ACTIVITY_COLUMNS = `
  ${tableColumns(objectiveActivity, "a")},
  (a.source_guild_seq IS NOT NULL AND EXISTS (
    SELECT 1 FROM group_messages m JOIN objectives o ON o.guild_id = m.guild_id
    WHERE o.id = a.objective_id AND m.seq = a.source_guild_seq
  )) AS source_in_chat`;

export async function insertObjectiveActivity(db: Queryable, entry: NewObjectiveActivity, now: Date): Promise<void> {
  await db.query(
    `INSERT INTO objective_activity (
       id, objective_id, org_id, kind, values, reason, actor_type, actor_id, actor_name,
       run_id, tool_call_id, source_guild_seq, created_at
     ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      entry.id,
      entry.objective_id,
      entry.org_id,
      entry.kind,
      formatJsonb(entry.values),
      entry.reason,
      entry.actor_type,
      entry.actor_id,
      entry.actor_name,
      entry.run_id,
      entry.tool_call_id,
      entry.source_guild_seq,
      stamp(now),
    ],
  );
}

/** A page of the objective's activity entries, newest first. */
export async function listObjectiveActivity(db: Queryable, objectiveId: string, page: TimePage): Promise<ObjectiveActivityRow[]> {
  const result = await db.query<ObjectiveActivityRow>(
    `SELECT ${ACTIVITY_COLUMNS}
     FROM objective_activity a
     WHERE a.objective_id = $1
       AND ${boundedBy("a.created_at", "a.id", 2, "text")}
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT $5`,
    [objectiveId, ...boundParameters(page.before), page.limit],
  );
  return result.rows;
}

/** A page of the messages of the guild's chat that are linked to the objective, newest first. */
export async function listObjectiveMessages(db: Queryable, key: ObjectiveKey, page: TimePage): Promise<GroupMessageRow[]> {
  const result = await db.query<GroupMessageRow>(
    `SELECT ${tableColumns(groupMessages, "m")}
     FROM group_messages m
     WHERE m.guild_id = $1 AND m.objective_id = $2
       AND ${boundedBy("m.created_at", "m.id", 3, "bigint")}
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT $6`,
    [key.guild_id, key.id, ...boundParameters(page.before), page.limit],
  );
  return result.rows;
}

/** Links the run to the objective, at `now` the first time. */
export async function linkObjectiveRun(db: Queryable, objectiveId: string, runId: string, now: Date): Promise<void> {
  await db.query(
    `INSERT INTO objective_runs (objective_id, run_id, linked_at) VALUES ($1, $2, $3)
     ON CONFLICT (objective_id, run_id) DO NOTHING`,
    [objectiveId, runId, stamp(now)],
  );
}

/** A run linked to an objective: its agent by the name it has now, its kind, its status, and what it cost. */
export type ObjectiveRunRow = Pick<InferSelectModel<typeof objectiveRuns>, "run_id" | "linked_at"> &
  Pick<InferSelectModel<typeof runs>, "agent_id" | "kind" | "status" | "created_at"> & {
    agent_name: InferSelectModel<typeof agents>["name"];
    cost_usd: number;
  };

/** The runs linked to the objective, the most recently linked first, each with the sum of its messages' costs. */
export async function listObjectiveRuns(db: Queryable, objectiveId: string): Promise<ObjectiveRunRow[]> {
  const result = await db.query<ObjectiveRunRow>(
    `SELECT l.run_id, l.linked_at, r.agent_id, a.name AS agent_name, r.kind, r.status, r.created_at,
            COALESCE((SELECT SUM(m.cost_usd) FROM messages m WHERE m.run_id = r.id), 0)::float8 AS cost_usd
     FROM objective_runs l
     JOIN runs r ON r.id = l.run_id
     JOIN agents a ON a.id = r.agent_id
     WHERE l.objective_id = $1
     ORDER BY l.linked_at DESC, l.run_id DESC`,
    [objectiveId],
  );
  return result.rows;
}

/** An objective as a run linked to it names it. */
export type RunObjectiveRow = Pick<InferSelectModel<typeof objectives>, "id" | "guild_id" | "title" | "state">;

/** The objectives the run is linked to, in the order it was linked to them. */
export async function listRunObjectives(db: Queryable, runId: string): Promise<RunObjectiveRow[]> {
  const result = await db.query<RunObjectiveRow>(
    `SELECT o.id, o.guild_id, o.title, o.state
     FROM objective_runs l JOIN objectives o ON o.id = l.objective_id
     WHERE l.run_id = $1
     ORDER BY l.linked_at, o.id`,
    [runId],
  );
  return result.rows;
}
