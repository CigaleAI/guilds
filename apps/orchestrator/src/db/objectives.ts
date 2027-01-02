import type { InferSelectModel } from "drizzle-orm";
import { formatJsonb } from "./codecs.js";
import { patchAssignments, tableColumns } from "./columns.js";
import { RowMissing } from "./errors.js";
import { newId } from "../lib/ids.js";
import { type Queryable, stamp } from "./pg.js";
import { objectiveBriefEntries, objectiveSpecRevisions, objectives } from "./schema/index.js";

type Objective = InferSelectModel<typeof objectives>;

/**
 * An objective with what its guild says of it now: whether its operator is on the guild's roster,
 * which is read when the objective is shown and never stored.
 */
export type ObjectiveRow = Objective & { operator_on_roster: boolean };

/** An objective, by its guild and its id. */
export type ObjectiveKey = Pick<Objective, "guild_id" | "id">;

/** Who wrote a part of an objective: an agent or a user, by id and by the name they had then. */
export type ObjectiveWriter = {
  type: Objective["created_by_type"];
  id: Objective["created_by_id"];
  name: Objective["created_by_name"];
};

/** An objective about to be opened. */
export type NewObjective = Pick<
  Objective,
  | "id"
  | "org_id"
  | "guild_id"
  | "title"
  | "summary"
  | "agent_id"
  | "agent_name"
  | "operator_user_id"
  | "operator_name"
  | "spec_text"
  | "spec_hash"
> & { created_by: ObjectiveWriter };

/** The columns a write to an objective may change. */
export type ObjectivePatch = Partial<
  Pick<
    Objective,
    | "title"
    | "summary"
    | "state"
    | "state_before_blocked"
    | "waiting_kind"
    | "waiting_request_id"
    | "waiting_agent_id"
    | "waiting_agent_name"
    | "waiting_text"
    | "agent_id"
    | "agent_name"
    | "operator_user_id"
    | "operator_name"
    | "links"
    | "spec_text"
    | "spec_version"
    | "spec_hash"
    | "closed_at"
  >
>;

const PATCH_COLUMNS = [
  "title",
  "summary",
  "state",
  "state_before_blocked",
  "waiting_kind",
  "waiting_request_id",
  "waiting_agent_id",
  "waiting_agent_name",
  "waiting_text",
  "agent_id",
  "agent_name",
  "operator_user_id",
  "operator_name",
  "links",
  "spec_text",
  "spec_version",
  "spec_hash",
  "closed_at",
] as const satisfies ReadonlyArray<keyof ObjectivePatch>;

/** The states a list keeps, the agent in charge it keeps, and the page it reads; a part left out keeps all. */
export type ObjectiveListFilter = {
  states?: ReadonlyArray<Objective["state"]>;
  agentId?: string;
  /** The cursor of the last objective of the page before: its `updated_at` and its id. */
  before?: ObjectiveCursor;
  limit?: number;
};

/** Where a page of objectives ended: the `updated_at` and the id of its last one. */
export type ObjectiveCursor = { updatedAt: string; id: string };

const OBJECTIVE_COLUMNS = `
  ${tableColumns(objectives, "o")},
  (o.operator_user_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM guild_operators ro WHERE ro.guild_id = o.guild_id AND ro.user_id = o.operator_user_id
  )) AS operator_on_roster`;

export async function insertObjective(db: Queryable, objective: NewObjective, now: Date): Promise<void> {
  await db.query(
    `INSERT INTO objectives (
       id, org_id, guild_id, title, summary, agent_id, agent_name, operator_user_id, operator_name,
       spec_text, spec_hash, created_by_type, created_by_id, created_by_name, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15)`,
    [
      objective.id,
      objective.org_id,
      objective.guild_id,
      objective.title,
      objective.summary,
      objective.agent_id,
      objective.agent_name,
      objective.operator_user_id,
      objective.operator_name,
      objective.spec_text,
      objective.spec_hash,
      objective.created_by.type,
      objective.created_by.id,
      objective.created_by.name,
      stamp(now),
    ],
  );
}

export async function getObjective(db: Queryable, key: ObjectiveKey): Promise<ObjectiveRow | null> {
  const result = await db.query<ObjectiveRow>(
    `SELECT ${OBJECTIVE_COLUMNS} FROM objectives o WHERE o.guild_id = $1 AND o.id = $2`,
    [key.guild_id, key.id],
  );
  return result.rows[0] ?? null;
}

/** The objective, its row locked until the transaction ends; null when the guild has none such. */
export async function lockObjective(db: Queryable, key: ObjectiveKey): Promise<ObjectiveRow | null> {
  const locked = await db.query(`SELECT id FROM objectives WHERE guild_id = $1 AND id = $2 FOR UPDATE`, [
    key.guild_id,
    key.id,
  ]);
  return locked.rows.length ? getObjective(db, key) : null;
}

/** The guild's objectives that `filter` keeps, the most recently changed first. */
export async function listObjectives(db: Queryable, guildId: string, filter: ObjectiveListFilter): Promise<ObjectiveRow[]> {
  const result = await db.query<ObjectiveRow>(
    `SELECT ${OBJECTIVE_COLUMNS}
     FROM objectives o
     WHERE o.guild_id = $1
       AND ($2::text[] IS NULL OR o.state = ANY($2::text[]))
       AND ($3::text IS NULL OR o.agent_id = $3)
       AND ($4::timestamptz IS NULL OR (o.updated_at, o.id) < ($4::timestamptz, $5::text))
     ORDER BY o.updated_at DESC, o.id DESC
     LIMIT $6`,
    [
      guildId,
      filter.states ? [...filter.states] : null,
      filter.agentId ?? null,
      filter.before?.updatedAt ?? null,
      filter.before?.id ?? null,
      filter.limit ?? null,
    ],
  );
  return result.rows;
}

/**
 * The guild's active objectives as a run of the agent lists them: the ones the agent is in charge
 * of first, then the most recently changed, at most `limit`.
 */
export async function listActiveObjectivesFor(db: Queryable, agent: ObjectiveViewer, limit: number): Promise<ObjectiveRow[]> {
  const result = await db.query<ObjectiveRow>(
    `SELECT ${OBJECTIVE_COLUMNS}
     FROM objectives o
     WHERE o.guild_id = $1 AND o.state IN ('open', 'blocked', 'in_review')
     ORDER BY (o.agent_id IS NOT DISTINCT FROM $2) DESC, o.updated_at DESC, o.id DESC
     LIMIT $3`,
    [agent.guild_id, agent.id, limit],
  );
  return result.rows;
}

/** The agent whose run lists its guild's objectives. */
export type ObjectiveViewer = { id: string; guild_id: string };

/** How many of the guild's objectives are active: open, blocked, or in review. */
export async function countActiveObjectives(db: Queryable, guildId: string): Promise<number> {
  const result = await db.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM objectives WHERE guild_id = $1 AND state IN ('open', 'blocked', 'in_review')`,
    [guildId],
  );
  return result.rows[0]?.count ?? 0;
}

/** The objectives among `ids` that are the guild's, in no set order. */
export async function listObjectivesByIds(db: Queryable, guildId: string, ids: readonly string[]): Promise<ObjectiveRow[]> {
  if (!ids.length) {
    return [];
  }
  const result = await db.query<ObjectiveRow>(
    `SELECT ${OBJECTIVE_COLUMNS} FROM objectives o WHERE o.guild_id = $1 AND o.id = ANY($2::text[])`,
    [guildId, [...ids]],
  );
  return result.rows;
}

/** Writes `patch` to the objective and stamps it as changed at `now`. */
export async function updateObjective(db: Queryable, key: ObjectiveKey, patch: ObjectivePatch, now: Date): Promise<void> {
  const { sets, values } = patchAssignments(patch, PATCH_COLUMNS, 4);
  const result = await db.query(
    `UPDATE objectives SET ${[...sets, "updated_at = $3"].join(", ")} WHERE guild_id = $1 AND id = $2`,
    [key.guild_id, key.id, stamp(now), ...values],
  );
  if (!result.rowCount) {
    throw new RowMissing("objective update failed");
  }
}

type BriefEntry = InferSelectModel<typeof objectiveBriefEntries>;

/** A brief entry with whether the message it cites as its source is still in the guild's chat. */
export type ObjectiveBriefEntryRow = BriefEntry & { source_in_chat: boolean };

/** A brief entry about to be added. */
export type NewBriefEntry = Pick<BriefEntry, "id" | "objective_id" | "position" | "text" | "source_guild_seq"> & {
  created_by: ObjectiveWriter;
};

/** The objective's brief entries, in the order they were added. */
export async function listBriefEntries(db: Queryable, objectiveId: string): Promise<ObjectiveBriefEntryRow[]> {
  const result = await db.query<ObjectiveBriefEntryRow>(
    `SELECT ${tableColumns(objectiveBriefEntries, "e")},
            (e.source_guild_seq IS NOT NULL AND EXISTS (
              SELECT 1 FROM group_messages m JOIN objectives o ON o.guild_id = m.guild_id
              WHERE o.id = e.objective_id AND m.seq = e.source_guild_seq
            )) AS source_in_chat
     FROM objective_brief_entries e
     WHERE e.objective_id = $1
     ORDER BY e.position, e.id`,
    [objectiveId],
  );
  return result.rows;
}

export async function insertBriefEntry(db: Queryable, entry: NewBriefEntry, now: Date): Promise<void> {
  await db.query(
    `INSERT INTO objective_brief_entries (
       id, objective_id, position, text, source_guild_seq, created_by_type, created_by_id, created_by_name,
       updated_by_type, updated_by_id, updated_by_name, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $6, $7, $8, $9, $9)`,
    [
      entry.id,
      entry.objective_id,
      entry.position,
      entry.text,
      entry.source_guild_seq,
      entry.created_by.type,
      entry.created_by.id,
      entry.created_by.name,
      stamp(now),
    ],
  );
}

/** Replaces the text of a brief entry, and records `writer` as who changed it last. */
export async function updateBriefEntryText(
  db: Queryable,
  entry: Pick<BriefEntry, "id" | "text">,
  writer: ObjectiveWriter,
  now: Date,
): Promise<void> {
  await db.query(
    `UPDATE objective_brief_entries
     SET text = $2, updated_by_type = $3, updated_by_id = $4, updated_by_name = $5, updated_at = $6
     WHERE id = $1`,
    [entry.id, entry.text, writer.type, writer.id, writer.name, stamp(now)],
  );
}

export async function deleteBriefEntry(db: Queryable, entryId: string): Promise<void> {
  await db.query(`DELETE FROM objective_brief_entries WHERE id = $1`, [entryId]);
}

export type ObjectiveSpecRevisionRow = InferSelectModel<typeof objectiveSpecRevisions>;

/** The spec text a write replaces: the objective's, at the version it was. */
export type ReplacedSpec = Pick<Objective, "id" | "spec_text" | "spec_version">;

/** Keeps the spec text being replaced as a version, stamped with who replaced it. */
export async function insertSpecRevision(db: Queryable, replaced: ReplacedSpec, writer: ObjectiveWriter, now: Date): Promise<void> {
  await db.query(
    `INSERT INTO objective_spec_revisions (
       objective_id, version, content_text, replaced_at, replaced_by_type, replaced_by_id, replaced_by_name
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [replaced.id, replaced.spec_version, replaced.spec_text, stamp(now), writer.type, writer.id, writer.name],
  );
}

/** Drops the versions of an objective's spec past the newest `keep`. */
export async function pruneSpecRevisions(db: Queryable, objectiveId: string, keep: number): Promise<void> {
  await db.query(
    `DELETE FROM objective_spec_revisions
     WHERE objective_id = $1 AND version IN (
       SELECT version FROM objective_spec_revisions WHERE objective_id = $1 ORDER BY version DESC OFFSET $2
     )`,
    [objectiveId, keep],
  );
}

/** The versions of the objective's spec that were replaced, newest first. */
export async function listSpecRevisions(db: Queryable, objectiveId: string): Promise<ObjectiveSpecRevisionRow[]> {
  const result = await db.query<ObjectiveSpecRevisionRow>(
    `SELECT ${tableColumns(objectiveSpecRevisions)} FROM objective_spec_revisions
     WHERE objective_id = $1 ORDER BY version DESC`,
    [objectiveId],
  );
  return result.rows;
}

/** Whether the guild's chat holds a message at `seq`. */
export async function groupMessageExists(db: Queryable, guildId: string, seq: number): Promise<boolean> {
  const result = await db.query(`SELECT 1 FROM group_messages WHERE guild_id = $1 AND seq = $2`, [guildId, seq]);
  return result.rows.length > 0;
}

/** A request an objective may wait on, as the check reads it under the request's lock. */
export type WaitedRequestRow = { id: string; state: "open" | "answered" | "withdrawn"; objective_id: string | null };

/** The guild's request, its row locked until the transaction ends; null when the guild has none such. */
export async function lockWaitedRequest(db: Queryable, guildId: string, requestId: string): Promise<WaitedRequestRow | null> {
  const result = await db.query<WaitedRequestRow>(
    `SELECT id, state, objective_id FROM operator_requests WHERE guild_id = $1 AND id = $2 FOR UPDATE`,
    [guildId, requestId],
  );
  return result.rows[0] ?? null;
}

/** How a request was settled, and by whom: a user, or nobody when its asking agent was deleted. */
export type RequestSettlement = {
  outcome: "answered" | "withdrawn";
  by: { id: string; name: string } | null;
};

/**
 * Ends the waits on a settled request: each objective that waits on it returns to the state it had
 * before it was blocked, with a `wait_ended` entry, and is returned. The caller holds the request's
 * row lock in the transaction that settles it, so a block and a settlement never cross.
 */
export async function endRequestWaits(
  db: Queryable,
  requestId: string,
  settlement: RequestSettlement,
  now: Date,
): Promise<ObjectiveKey[]> {
  const waiting = await db.query<Pick<Objective, "id" | "guild_id" | "org_id" | "state_before_blocked">>(
    `SELECT id, guild_id, org_id, state_before_blocked FROM objectives
     WHERE waiting_request_id = $1 AND state = 'blocked'
     ORDER BY id
     FOR UPDATE`,
    [requestId],
  );
  for (const objective of waiting.rows) {
    const state = objective.state_before_blocked ?? "open";
    await db.query(
      `UPDATE objectives
       SET state = $2, state_before_blocked = NULL, waiting_kind = NULL, waiting_request_id = NULL, updated_at = $3
       WHERE id = $1`,
      [objective.id, state, stamp(now)],
    );
    await db.query(
      `INSERT INTO objective_activity (id, objective_id, org_id, kind, values, actor_type, actor_id, actor_name, created_at)
       VALUES ($8, $1, $2, 'wait_ended', $3::jsonb, $4, $5, $6, $7)`,
      [
        objective.id,
        objective.org_id,
        formatJsonb({ kind: "wait_ended", request_id: requestId, outcome: settlement.outcome, state }),
        settlement.by === null ? "platform" : "user",
        settlement.by?.id ?? null,
        settlement.by?.name ?? "platform",
        stamp(now),
        newId("oact"),
      ],
    );
  }
  return waiting.rows.map(({ guild_id, id }) => ({ guild_id, id }));
}
