import type { InferSelectModel } from "drizzle-orm";
import type { ChangeActor } from "../lib/change-actor.js";
import { newId } from "../lib/ids.js";
import { type Queryable, stamp } from "./pg.js";
import type { artifactAccess } from "./schema/index.js";

type AccessRow = InferSelectModel<typeof artifactAccess>;

/** A mode an access list gives: `read` or `write`. */
export type ArtifactMode = Exclude<AccessRow["mode"], "none">;

/** What an access list row names: a note, a file, or a collection. */
export type AccessTargetRef = { kind: AccessRow["target_kind"]; id: string };

/** An item an access list row names, with the organisation it belongs to. */
export type OrgAccessTargetRef = AccessTargetRef & { orgId: string };

/** One row of an access list as written: its subject and the mode it gives. */
export type AccessGrantRow = { type: AccessRow["subject_type"]; id: string; mode: AccessRow["mode"] };

/** One row of an item's access list, with the name of its subject and the guild it sits in. */
export type AccessEntryRow = {
  type: AccessRow["subject_type"];
  id: string;
  mode: AccessRow["mode"];
  name: string;
  guild_id: string | null;
  guild_name: string | null;
};

/**
 * Who reads: the organisation, guild, and agent it reads as, whether it is the operator, and the
 * guilds and agents it never reaches.
 */
export type ArtifactReader = {
  orgId: string;
  guildId: string | null;
  agentId: string | null;
  operator: boolean;
  hidden: { guildIds: readonly string[]; agentIds: readonly string[] };
};

/**
 * The SQL for an agent's mode on the item of `kind` whose id is the SQL `targetId`: its own row
 * when it has one, otherwise the better of its guild's row and its organisation's. It yields
 * `none` for an agent row that shuts the agent out, and NULL when no row reaches it. `max` picks
 * `write` over `read`, and guild and organisation rows are never `none`.
 */
export function agentModeSql(
  kind: AccessRow["target_kind"],
  targetId: string,
  reader: ArtifactReader,
  values: unknown[],
): string {
  values.push(kind, reader.agentId ?? "", reader.guildId ?? "", reader.orgId);
  const org = values.length;
  const [target, agent, guild] = [org - 3, org - 2, org - 1];
  return `COALESCE(
      (SELECT x.mode FROM artifact_access x
        WHERE x.target_kind = $${target} AND x.target_id = ${targetId}
          AND x.subject_type = 'agent' AND x.subject_id = $${agent}),
      (SELECT max(x.mode) FROM artifact_access x
        WHERE x.target_kind = $${target} AND x.target_id = ${targetId}
          AND ((x.subject_type = 'guild' AND x.subject_id = $${guild})
               OR (x.subject_type = 'org' AND x.subject_id = $${org}))))`;
}

/** The mode an agent's access list rows give it on one item, or null when no row reaches it. */
export async function readAgentMode(
  db: Queryable,
  reader: ArtifactReader,
  target: AccessTargetRef,
): Promise<AccessRow["mode"] | null> {
  const values: unknown[] = [target.id];
  const result = await db.query<{ mode: AccessRow["mode"] | null }>(
    `SELECT ${agentModeSql(target.kind, "$1", reader, values)} AS mode`,
    values,
  );
  return result.rows[0]?.mode ?? null;
}

/**
 * Whether an item's access list hides it from a reader that does not reach `hidden`'s guilds and
 * agents: the list is not empty and every row names one of them. An empty list hides nothing.
 */
export async function isHiddenByList(
  db: Queryable,
  target: AccessTargetRef,
  hidden: ArtifactReader["hidden"],
): Promise<boolean> {
  if (!hidden.guildIds.length && !hidden.agentIds.length) {
    return false;
  }
  const result = await db.query<{ hidden: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM artifact_access x WHERE x.target_kind = $1 AND x.target_id = $2)
        AND NOT EXISTS (
              SELECT 1 FROM artifact_access x
               WHERE x.target_kind = $1 AND x.target_id = $2
                 AND NOT ((x.subject_type = 'guild' AND x.subject_id = ANY($3::text[]))
                          OR (x.subject_type = 'agent' AND x.subject_id = ANY($4::text[])))) AS hidden`,
    [target.kind, target.id, hidden.guildIds, hidden.agentIds],
  );
  return result.rows[0]?.hidden ?? false;
}

/** Whether an item is in a guild's scope: its access list has a row for the guild, for one of its agents, or for the organisation. */
export async function isInGuildScope(db: Queryable, target: AccessTargetRef, guildId: string): Promise<boolean> {
  const result = await db.query<{ found: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM artifact_access x
        WHERE x.target_kind = $1 AND x.target_id = $2
          AND (x.subject_type = 'org'
               OR (x.subject_type = 'guild' AND x.subject_id = $3)
               OR (x.subject_type = 'agent' AND x.subject_id IN (SELECT id FROM agents WHERE guild_id = $3)))
     ) AS found`,
    [target.kind, target.id, guildId],
  );
  return result.rows[0]?.found ?? false;
}

/** An item's access list: the organisation first, then guilds, then agents by guild. */
export async function listAccessEntries(db: Queryable, target: AccessTargetRef): Promise<AccessEntryRow[]> {
  const result = await db.query<AccessEntryRow>(
    `SELECT x.subject_type AS type, x.subject_id AS id, x.mode,
            COALESCE(o.name, g.name, ag.name, x.subject_id) AS name,
            COALESCE(g.id, ag.guild_id) AS guild_id,
            COALESCE(g.name, agg.name) AS guild_name
       FROM artifact_access x
       LEFT JOIN orgs o ON x.subject_type = 'org' AND o.id = x.subject_id
       LEFT JOIN guilds g ON x.subject_type = 'guild' AND g.id = x.subject_id
       LEFT JOIN agents ag ON x.subject_type = 'agent' AND ag.id = x.subject_id
       LEFT JOIN guilds agg ON agg.id = ag.guild_id
      WHERE x.target_kind = $1 AND x.target_id = $2
      ORDER BY CASE x.subject_type WHEN 'org' THEN 0 WHEN 'guild' THEN 1 ELSE 2 END, guild_name, name`,
    [target.kind, target.id],
  );
  return result.rows;
}

/**
 * Locks an item's access list, the rows it does not have included, for the rest of the transaction
 * `db` runs. Every writer of one item's list calls it in its transaction before it reads the list
 * it compares with, so writers of the same list run one after the other. Two items whose keys hash
 * alike only wait for each other. It also locks the row of a note or a file, so its version stays,
 * and the rows the list has, so a removal of a guild's or an agent's rows from every list waits.
 */
export async function lockItemAccess(db: Queryable, target: AccessTargetRef): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('artifact_access:' || $1::text || ':' || $2::text, 0))`, [
    target.kind,
    target.id,
  ]);
  await db.query(`SELECT id FROM artifacts WHERE id = $1 AND kind = $2 FOR UPDATE`, [target.id, target.kind]);
  await db.query(
    `SELECT id FROM artifact_access WHERE target_kind = $1 AND target_id = $2 ORDER BY id FOR UPDATE`,
    [target.kind, target.id],
  );
}

/** Writes one subject's row on an item's access list, replacing the mode a row of it already gives. */
export async function upsertAccessRow(
  db: Queryable,
  target: OrgAccessTargetRef,
  grant: AccessGrantRow,
  actor: ChangeActor,
): Promise<void> {
  await db.query(
    `INSERT INTO artifact_access (
       id, org_id, target_kind, target_id, subject_type, subject_id, mode,
       created_by_type, created_by_id, created_by_name, created_at,
       updated_by_type, updated_by_id, updated_by_name, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$8,$9,$10,$11)
     ON CONFLICT (target_kind, target_id, subject_type, subject_id)
     DO UPDATE SET mode = EXCLUDED.mode, updated_by_type = EXCLUDED.updated_by_type,
                   updated_by_id = EXCLUDED.updated_by_id, updated_by_name = EXCLUDED.updated_by_name,
                   updated_at = EXCLUDED.updated_at`,
    [
      newId("aacc"),
      target.orgId,
      target.kind,
      target.id,
      grant.type,
      grant.id,
      grant.mode,
      actor.actorType,
      actor.actorId,
      actor.actorName,
      stamp(new Date()),
    ],
  );
}

/** Removes one subject's row from an item's access list. */
export async function deleteAccessRow(
  db: Queryable,
  target: AccessTargetRef,
  subject: Pick<AccessGrantRow, "type" | "id">,
): Promise<void> {
  await db.query(
    `DELETE FROM artifact_access
      WHERE target_kind = $1 AND target_id = $2 AND subject_type = $3 AND subject_id = $4`,
    [target.kind, target.id, subject.type, subject.id],
  );
}

/** Removes an item's whole access list. */
export async function deleteAccessList(db: Queryable, target: AccessTargetRef): Promise<void> {
  await db.query(`DELETE FROM artifact_access WHERE target_kind = $1 AND target_id = $2`, [
    target.kind,
    target.id,
  ]);
}

/**
 * The predicate over the artifact `a` for an item whose access list is not empty and whose every
 * row matches the SQL predicate `subjectRow` over a row `x`.
 */
function listNamesOnlySql(subjectRow: string): string {
  const listed = `SELECT 1 FROM artifact_access x WHERE x.target_kind = a.kind AND x.target_id = a.id`;
  return `(EXISTS (${listed}) AND NOT EXISTS (${listed} AND NOT ${subjectRow}))`;
}

/**
 * Removes, when the guild `guildId` names is private, every note and file, live or deleted, that
 * only its operators could see: those homed in it, and those with no home whose access list is not
 * empty and names only the guild and its agents. Each goes with its change history (its
 * `file_changes` rows go by cascade), its access list, and its access list's entries in the
 * configuration log. A guild that is not private loses nothing. It runs before the guild's and its
 * agents' access rows go. The bytes of a live file stay in the blob store.
 */
export async function purgePrivateGuildNotesAndFiles(db: Queryable, guildId: string): Promise<void> {
  const guildRow = `((x.subject_type = 'guild' AND x.subject_id = g.id)
                     OR (x.subject_type = 'agent' AND x.subject_id IN (SELECT ag.id FROM agents ag WHERE ag.guild_id = g.id)))`;
  await db.query(
    `WITH gone AS (
       DELETE FROM artifacts a
        USING guilds g
        WHERE g.id = $1 AND g.visibility = 'private' AND a.org_id = g.org_id AND a.kind IN ('note', 'file')
          AND (a.origin_guild_id = g.id OR (a.origin_guild_id IS NULL AND ${listNamesOnlySql(guildRow)}))
       RETURNING a.org_id, a.kind, a.id
     ), unlisted AS (
       DELETE FROM artifact_access x USING gone
        WHERE x.target_kind = gone.kind AND x.target_id = gone.id
     )
     DELETE FROM config_changes c USING gone
      WHERE c.org_id = gone.org_id AND c.target_kind = gone.kind AND c.target_id = gone.id`,
    [guildId],
  );
}

/**
 * Homes in the agent's guild, when that guild is private, every note and file with no home, live or
 * deleted, whose access list is not empty and names only the agent `agentId` names, so it stays
 * hidden from the operators outside the guild once the agent's rows go. It runs before they go.
 */
export async function homeAgentOnlyNotesAndFiles(db: Queryable, agentId: string): Promise<void> {
  await db.query(
    `UPDATE artifacts a SET origin_guild_id = g.id
       FROM agents ag JOIN guilds g ON g.id = ag.guild_id
      WHERE ag.id = $1 AND g.visibility = 'private' AND a.org_id = g.org_id
        AND a.kind IN ('note', 'file') AND a.origin_guild_id IS NULL
        AND ${listNamesOnlySql(`(x.subject_type = 'agent' AND x.subject_id = ag.id)`)}`,
    [agentId],
  );
}

/** The name of an access subject of the organisation, and the guild it sits in; null when it has none such. */
const SUBJECT_SQL: Record<AccessRow["subject_type"], string> = {
  org: `SELECT name, NULL::text AS guild_id FROM orgs WHERE id = $1 AND id = $2`,
  guild: `SELECT name, id AS guild_id FROM guilds WHERE id = $1 AND org_id = $2`,
  agent: `SELECT name, guild_id FROM agents WHERE id = $1 AND org_id = $2`,
};

export async function getAccessSubject(
  db: Queryable,
  orgId: string,
  subject: Pick<AccessGrantRow, "type" | "id">,
): Promise<{ name: string; guild_id: string | null } | null> {
  const result = await db.query<{ name: string; guild_id: string | null }>(SUBJECT_SQL[subject.type], [
    subject.id,
    orgId,
  ]);
  return result.rows[0] ?? null;
}
