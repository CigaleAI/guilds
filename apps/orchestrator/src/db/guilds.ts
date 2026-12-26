import type { InferSelectModel } from "drizzle-orm";
import { pickColumns, tableColumns } from "./columns.js";
import { GuildNameTaken, LastGuildAdmin, RowMissing } from "./errors.js";
import { type Queryable, stamp, withTransaction } from "./pg.js";
import {
  DEFAULT_AGENT_MESSAGE_LIMIT,
  DEFAULT_GUILD_AGENTS,
  guildOperators,
  guildRepositories,
  guilds,
  mcpConnections,
  orgs,
  secrets,
  users,
} from "./schema/index.js";
import { deleteGuildUsage } from "./usage.js";
import { purgePrivateGuildNotesAndFiles } from "./artifact-access.js";

type Guild = InferSelectModel<typeof guilds>;
type McpConnection = InferSelectModel<typeof mcpConnections>;
type Secret = InferSelectModel<typeof secrets>;
type GuildOperator = InferSelectModel<typeof guildOperators>;

export type GuildOperatorRow = Pick<InferSelectModel<typeof guildOperators>, "user_id" | "role"> &
  Pick<InferSelectModel<typeof users>, "name">;

const GUILD_KEYS = [
  "id",
  "name",
  "about",
  "description",
  "max_agents",
  "git_author_email",
  "org_id",
  "group_agent_message_limit",
  "visibility",
  "routines_enabled",
  "keep_tool_result_generations",
  "created_at",
  "updated_at",
] as const;

export type GuildRow = Pick<Guild, (typeof GUILD_KEYS)[number]> & {
  org_slug: InferSelectModel<typeof orgs>["slug"];
  operators: GuildOperatorRow[];
};

export type SoleAdminGuildRow = Pick<Guild, "id" | "name" | "org_id">;

export type GuildRepositoryRow = InferSelectModel<typeof guildRepositories>;

const GUILD_REPOSITORY_COLUMNS = tableColumns(guildRepositories);
const GUILD_REPOSITORY_COLUMNS_R = tableColumns(guildRepositories, "r");

/**
 * A repository with the status and account of the login it is reached through, and the name of
 * the secret that holds its access token, when it has one.
 */
export type GuildRepositoryListItemRow = GuildRepositoryRow & {
  connection_status: McpConnection["status"] | null;
  connection_account: McpConnection["account_hint"] | null;
  secret_name: Secret["name"] | null;
};

export type GuildPatch = {
  name?: string | null | undefined;
  about?: string | null | undefined;
  visibility?: string | null | undefined;
  routinesEnabled?: boolean | null | undefined;
  description?: string | null | undefined;
  maxAgents?: number | null | undefined;
  gitAuthorEmail?: string | null | undefined;
  keepToolResultGenerations?: number | null | undefined;
};

export type NewGuild = {
  guildId: string;
  name: string;
  orgId: string;
  about?: string | undefined;
  agentMessageLimit?: number | undefined;
  visibility?: string | undefined;
  creatorUserId?: string | null | undefined;
  description?: string | undefined;
  maxAgents?: number | undefined;
};

export type NewGuildRepository = {
  id: string;
  guildId: string;
  name: string;
  url: string;
  defaultBranch: string;
  provider: GuildRepositoryRow["provider"];
  connectionId: GuildRepositoryRow["connection_id"];
  secretId: GuildRepositoryRow["secret_id"];
  username: GuildRepositoryRow["username"];
  remoteId: GuildRepositoryRow["remote_id"];
};

export type GuildTextRow = Pick<Guild, "about" | "description">;

/** A user's operator role on a guild; a null role removes them as an operator. */
export type GuildOperatorChange = Pick<GuildOperator, "guild_id" | "user_id"> & {
  role: GuildOperator["role"] | null;
};

// Operators of guild `p`, oldest first: [{ user_id, name, role }].
export function guildOperatorsColumn(alias: string): string {
  return `
  (SELECT COALESCE(
            jsonb_agg(jsonb_build_object('user_id', go.user_id, 'name', u.name, 'role', go.role)
                      ORDER BY go.created_at, u.name),
            '[]'::jsonb)
   FROM guild_operators go JOIN users u ON u.id = go.user_id
   WHERE go.guild_id = p.id) AS ${alias}`;
}

/** Guilds `p` that the user `userRef` names can see: org-visible ones, and private ones they operate. */
export function guildVisibleTo(userRef: string): string {
  return `(p.visibility <> 'private'
           OR EXISTS (SELECT 1 FROM guild_operators go WHERE go.guild_id = p.id AND go.user_id = ${userRef}))`;
}

const GUILD_COLUMNS = `
  ${pickColumns(guilds, GUILD_KEYS, "p")}, o.slug AS org_slug,
  ${guildOperatorsColumn("operators")}`;

/** Writes the fields `options` sets and returns the guild's text after, or null when no guild has `guildId`. */
export async function updateGuild(
  client: Queryable,
  guildId: string,
  now: Date,
  options: GuildPatch,
): Promise<GuildTextRow | null> {
  const result = await client.query<GuildTextRow>(
    `UPDATE guilds
     SET about = COALESCE($2, about),
         visibility = COALESCE($3, visibility),
         routines_enabled = COALESCE($5, routines_enabled),
         description = COALESCE($6, description),
         max_agents = COALESCE($7, max_agents),
         git_author_email = COALESCE($8, git_author_email),
         name = COALESCE($9, name),
         keep_tool_result_generations = COALESCE($10, keep_tool_result_generations),
         updated_at = $4
     WHERE id = $1
     RETURNING about, description`,
    [
      guildId,
      options.about ?? null,
      options.visibility ?? null,
      stamp(now),
      options.routinesEnabled ?? null,
      options.description ?? null,
      options.maxAgents ?? null,
      options.gitAuthorEmail ?? null,
      options.name ?? null,
      options.keepToolResultGenerations ?? null,
    ],
  );
  return result.rows[0] ?? null;
}

export async function listGuilds(
  pool: Queryable,
  orgId: string | null = null,
): Promise<GuildRow[]> {
  const result = await pool.query<GuildRow>(
    `SELECT ${GUILD_COLUMNS}
     FROM guilds p JOIN orgs o ON o.id = p.org_id
     WHERE $1::text IS NULL OR p.org_id = $1
     ORDER BY p.created_at`,
    [orgId],
  );
  return result.rows;
}

export async function listGuildsForUser(
  pool: Queryable,
  orgId: string,
  userId: string,
): Promise<GuildRow[]> {
  const result = await pool.query<GuildRow>(
    `SELECT ${GUILD_COLUMNS}
     FROM guilds p JOIN orgs o ON o.id = p.org_id
     WHERE p.org_id = $1
       AND ${guildVisibleTo("$2")}
     ORDER BY p.created_at`,
    [orgId, userId],
  );
  return result.rows;
}

/** The organisation's private guilds the user does not operate, with their agents. */
export async function hiddenGuildsFor(
  pool: Queryable,
  orgId: string,
  userId: string,
): Promise<{ guildIds: string[]; agentIds: string[] }> {
  const result = await pool.query<{ id: string; agent_ids: string[] }>(
    `SELECT p.id, COALESCE(array_agg(a.id) FILTER (WHERE a.id IS NOT NULL), '{}') AS agent_ids
     FROM guilds p LEFT JOIN agents a ON a.guild_id = p.id
     WHERE p.org_id = $1 AND NOT ${guildVisibleTo("$2")}
     GROUP BY p.id`,
    [orgId, userId],
  );
  return {
    guildIds: result.rows.map((row) => row.id),
    agentIds: result.rows.flatMap((row) => row.agent_ids),
  };
}

// Members of the guild's organisation who can see it: everyone for an
// org-visible guild, its operators for a private one.
export async function listGuildViewerIds(pool: Queryable, guildId: string): Promise<string[]> {
  const result = await pool.query<{ user_id: string }>(
    `SELECT m.user_id
     FROM guilds p JOIN org_members m ON m.org_id = p.org_id
     WHERE p.id = $1 AND ${guildVisibleTo("m.user_id")}
     ORDER BY m.user_id`,
    [guildId],
  );
  return result.rows.map((row) => row.user_id);
}

export async function insertGuild(pool: Queryable, guild: NewGuild, now: Date): Promise<void> {
  const about = guild.about ?? "";
  const agentMessageLimit = guild.agentMessageLimit ?? DEFAULT_AGENT_MESSAGE_LIMIT;
  const visibility = guild.visibility ?? "org";
  const creatorUserId = guild.creatorUserId ?? null;
  const description = guild.description ?? "";
  const maxAgents = guild.maxAgents ?? DEFAULT_GUILD_AGENTS;
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO guilds (id, name, org_id, created_at, updated_at, about, description, max_agents, group_agent_message_limit, visibility)
       VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8, $9)`,
      [
        guild.guildId,
        guild.name,
        guild.orgId,
        stamp(now),
        about,
        description,
        maxAgents,
        agentMessageLimit,
        visibility,
      ],
    );
    if (creatorUserId !== null) {
      await client.query(
        `INSERT INTO guild_operators (org_id, guild_id, user_id, role, created_at)
         VALUES ($1, $2, $3, 'admin', $4)`,
        [guild.orgId, guild.guildId, creatorUserId, stamp(now)],
      );
    }
  });
}

/**
 * Deletes a guild with its own collections and the access rows naming it or one of its agents. A
 * private guild's notes and files, live or deleted, go with it, with their history: those homed in
 * it, and those with no home that only its rows and its agents' rows reached
 * (`purgePrivateGuildNotesAndFiles`). Those of a guild that is not private stay, without a home. A
 * note or a file homed elsewhere keeps its home, whatever rows its list is left with.
 */
export async function deleteGuild(pool: Queryable, guildId: string): Promise<void> {
  await withTransaction(pool, async (client) => {
    await deleteGuildUsage(client, guildId);
    const now = new Date().toISOString();
    await client.query(
      `UPDATE artifacts SET deleted_at = $2, updated_at = $2
        WHERE deleted_at IS NULL
          AND collection_id IN (SELECT id FROM artifact_collections WHERE guild_id = $1 AND deleted_at IS NULL)`,
      [guildId, now],
    );
    await client.query(
      `UPDATE artifact_collections SET deleted_at = $2, updated_at = $2 WHERE guild_id = $1 AND deleted_at IS NULL`,
      [guildId, now],
    );
    await purgePrivateGuildNotesAndFiles(client, guildId);
    await client.query(
      `DELETE FROM artifact_access
        WHERE (subject_type = 'guild' AND subject_id = $1)
           OR (subject_type = 'agent' AND subject_id IN (SELECT id FROM agents WHERE guild_id = $1))
           OR (target_kind = 'collection' AND target_id IN (SELECT id FROM artifact_collections WHERE guild_id = $1))`,
      [guildId],
    );
    // A secret whose every grant goes with the guild goes with it.
    await client.query(
      `DELETE FROM secrets s
        WHERE NOT s.org_wide
          AND EXISTS (SELECT 1 FROM secret_grants g WHERE g.secret_id = s.id)
          AND NOT EXISTS (
                SELECT 1 FROM secret_grants g LEFT JOIN agents a ON a.id = g.agent_id
                 WHERE g.secret_id = s.id AND COALESCE(g.guild_id, a.guild_id) <> $1)`,
      [guildId],
    );
    await client.query(`DELETE FROM guilds WHERE id = $1`, [guildId]);
  });
}

export async function getGuild(pool: Queryable, guildId: string): Promise<GuildRow | null> {
  const result = await pool.query<GuildRow>(
    `SELECT ${GUILD_COLUMNS}
     FROM guilds p JOIN orgs o ON o.id = p.org_id
     WHERE p.id = $1`,
    [guildId],
  );
  return result.rows[0] ?? null;
}

/** A guild's about and description, locked for the rest of the transaction `db` runs; null when there is no such guild. */
export async function lockGuildText(db: Queryable, guildId: string): Promise<GuildTextRow | null> {
  const result = await db.query<GuildTextRow>(
    `SELECT about, description FROM guilds WHERE id = $1 FOR UPDATE`,
    [guildId],
  );
  return result.rows[0] ?? null;
}

/**
 * Locks `guildIds` and the user's operator roles on them for the rest of the transaction `db` runs, so
 * what the user sees and administers there does not change under it.
 */
export async function lockGuildAuthority(db: Queryable, userId: string, guildIds: string[]): Promise<void> {
  await db.query(`SELECT id FROM guilds WHERE id = ANY($1::text[]) ORDER BY id FOR SHARE`, [guildIds]);
  await db.query(
    `SELECT guild_id FROM guild_operators WHERE guild_id = ANY($1::text[]) AND user_id = $2 ORDER BY guild_id FOR SHARE`,
    [guildIds, userId],
  );
}

// Grants `role` to an organisation member, or removes the operator when
// `role` is null. The guild keeps at least one admin, and an operator's
// name stays distinct from its agents' names.
export async function setGuildOperator(
  pool: Queryable,
  change: GuildOperatorChange,
  now: Date,
): Promise<GuildRow | null> {
  const { guild_id: guildId, user_id: userId, role } = change;
  const changed = await withTransaction(pool, async (client) => {
    const guild =
      (
        await client.query<{ org_id: string }>(
          `SELECT org_id FROM guilds WHERE id = $1 FOR UPDATE`,
          [guildId],
        )
      ).rows[0] ?? null;
    if (!guild) {
      return false;
    }
    if (role === null) {
      await client.query(`DELETE FROM guild_operators WHERE guild_id = $1 AND user_id = $2`, [
        guildId,
        userId,
      ]);
    } else {
      const clash =
        (
          await client.query<{ name: string }>(
            `SELECT u.name FROM users u JOIN agents a ON a.name = u.name AND a.guild_id = $1
             WHERE u.id = $2`,
            [guildId, userId],
          )
        ).rows[0] ?? null;
      if (clash) {
        throw new GuildNameTaken(clash.name, "agent");
      }
      await client.query(
        `INSERT INTO guild_operators (org_id, guild_id, user_id, role, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (guild_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
        [guild.org_id, guildId, userId, role, stamp(now)],
      );
    }
    const admins =
      (
        await client.query<{ n: number }>(
          `SELECT COUNT(*)::int AS n FROM guild_operators WHERE guild_id = $1 AND role = 'admin'`,
          [guildId],
        )
      ).rows[0] ?? null;
    if ((admins?.n ?? 0) < 1) {
      throw new LastGuildAdmin();
    }
    return true;
  });
  return changed ? getGuild(pool, guildId) : null;
}

// Guilds in which this user is the only admin, optionally within one organisation.
export async function soleAdminGuilds(
  pool: Queryable,
  userId: string,
  orgId: string | null = null,
): Promise<SoleAdminGuildRow[]> {
  const result = await pool.query<SoleAdminGuildRow>(
    `SELECT p.id, p.name, p.org_id
     FROM guild_operators go
     JOIN guilds p ON p.id = go.guild_id
     WHERE go.user_id = $1
       AND go.role = 'admin'
       AND ($2::text IS NULL OR go.org_id = $2)
       AND NOT EXISTS (
         SELECT 1 FROM guild_operators other
         WHERE other.guild_id = go.guild_id AND other.role = 'admin' AND other.user_id <> go.user_id
       )
     ORDER BY p.name`,
    [userId, orgId],
  );
  return result.rows;
}

export async function countGuildAgents(pool: Queryable, guildId: string): Promise<number> {
  const result = await pool.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM agents WHERE guild_id = $1`,
    [guildId],
  );
  return result.rows[0]?.count ?? 0;
}

export async function listGuildRepositories(
  pool: Queryable,
  guildId: string,
): Promise<GuildRepositoryListItemRow[]> {
  const result = await pool.query<GuildRepositoryListItemRow>(
    `SELECT ${GUILD_REPOSITORY_COLUMNS_R},
            c.status AS connection_status, c.account_hint AS connection_account, s.name AS secret_name
       FROM guild_repositories r
       LEFT JOIN mcp_connections c ON c.id = r.connection_id
       LEFT JOIN secrets s ON s.id = r.secret_id
      WHERE r.guild_id = $1
      ORDER BY r.name`,
    [guildId],
  );
  return result.rows;
}

export async function insertGuildRepository(
  pool: Queryable,
  repository: NewGuildRepository,
  now: Date,
): Promise<GuildRepositoryRow> {
  const result = await pool.query<GuildRepositoryRow>(
    `INSERT INTO guild_repositories (id, guild_id, name, url, default_branch, provider, connection_id, secret_id, username, remote_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
     RETURNING ${GUILD_REPOSITORY_COLUMNS}`,
    [
      repository.id,
      repository.guildId,
      repository.name,
      repository.url,
      repository.defaultBranch,
      repository.provider,
      repository.connectionId,
      repository.secretId,
      repository.username,
      repository.remoteId,
      stamp(now),
    ],
  );
  const row = result.rows[0] ?? null;
  if (!row) {
    throw new RowMissing("guild repository insert failed");
  }
  return row;
}

export async function deleteGuildRepository(
  pool: Queryable,
  guildId: string,
  repositoryId: string,
): Promise<GuildRepositoryRow | null> {
  const result = await pool.query<GuildRepositoryRow>(
    `DELETE FROM guild_repositories WHERE guild_id = $1 AND id = $2
     RETURNING ${GUILD_REPOSITORY_COLUMNS}`,
    [guildId, repositoryId],
  );
  return result.rows[0] ?? null;
}
