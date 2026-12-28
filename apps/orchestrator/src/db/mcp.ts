import type { InferSelectModel } from "drizzle-orm";
import type pg from "pg";
import { newId } from "../lib/ids.js";
import {
  insertToolOffBindingsIfAbsent,
  upsertMcpBinding,
  type BindingKey,
  type CoveredScope,
  type McpConnectionBinding,
} from "./bindings.js";
import { pickColumns, ownerRefs } from "./columns.js";
import { RowMissing } from "./errors.js";
import { formatJsonb } from "./codecs.js";
import { type Queryable, stamp, withTransaction } from "./pg.js";
import { guildRepositories, mcpConnections, mcpTools, type ConnectionSettings, type RepositorySelection, type ToolInputSchema } from "./schema/index.js";

/** The key of a login's stored settings that holds its generation. No row read here carries it in `settings`. */
const LOGIN_GENERATION_KEY = "login_generation";

/** The generation of a login whose stored settings name none. */
export const INITIAL_LOGIN_GENERATION = "initial";

/**
 * Which sign-in a login's credentials come from: a new value each time the login is connected or
 * reconnected, the same one across token refreshes and settings saves.
 */
type LoginGeneration = { login_generation: string };

/** A connection with the guild, agent and organisation its owner resolves to. */
export type ScopedMcpConnectionRow = InferSelectModel<typeof mcpConnections> & LoginGeneration;

const MCP_CONNECTION_KEYS = [
  "id",
  "mcp_server_id",
  "owner_scope",
  "owner_id",
  "account_hint",
  "status",
  "ciphertext",
  "nonce",
  "oauth_state",
  "created_at",
  "updated_at",
  "rotated_at",
] as const;

export type McpConnectionRow = Pick<
  ScopedMcpConnectionRow,
  (typeof MCP_CONNECTION_KEYS)[number] | "settings" | "login_generation"
>;

export type DeletedMcpConnectionRow = Pick<McpConnectionRow, "id">;

export type McpToolRow = InferSelectModel<typeof mcpTools>;

export type NewMcpConnection = {
  connectionId: string;
  bindingId: string;
  serverId: string;
  ownerScope: McpConnectionRow["owner_scope"];
  ownerId: string | null;
  ciphertext: Buffer;
  nonce: Buffer;
  oauthState?: string | null | undefined;
  bind?: boolean | undefined;
  status?: McpConnectionRow["status"] | undefined;
  accountHint?: string | undefined;
  /** The login's settings; a login that replaces one keeps its settings without it. */
  settings?: ConnectionSettings | undefined;
};

/** A login's stored credentials and where its sign-in stands. */
export type McpConnectionLogin = {
  ciphertext: Buffer;
  nonce: Buffer;
  status: McpConnectionRow["status"];
  accountHint: string;
  oauthState: string | null;
};

export type NewMcpTool = {
  remote_name: string;
  namespaced_name: string;
  description: string;
  input_schema: ToolInputSchema;
  read_only_hint?: boolean | null | undefined;
  destructive_hint?: boolean | null | undefined;
};

/** Tools turned off for an owner: the scope and its id, and the tools' namespaced names. */
export type McpToolsOff = { owner: Pick<BindingKey, "scope" | "scopeId">; namespacedNames: string[] };

/** What a login listed: its tools, and the ones that start Off for its owner; null when none do. */
export type McpToolListing = { tools: NewMcpTool[]; startOff: McpToolsOff | null };

/** A login's settings, and the status and account hint written with them. */
export type McpConnectionSettingsPatch = Pick<McpConnectionRow, "settings"> &
  Partial<Pick<McpConnectionRow, "status" | "account_hint">>;

type GuildRepository = InferSelectModel<typeof guildRepositories>;

/** A guild and the GitHub login some of its repositories are reached through. */
export type GuildRepositoryLogin = Pick<GuildRepository, "guild_id"> & {
  connection_id: NonNullable<GuildRepository["connection_id"]>;
};

/** A repository a login lists under `name`, with GitHub's id for it and its current URL. */
export type IdentifiedGithubRepository = Pick<RepositorySelection, "name" | "url"> &
  Required<Pick<RepositorySelection, "remote_id">>;

/** A repository a GitHub login gives a guild. */
export type ConnectionGuildRepository = {
  id: string;
  name: string;
  url: string;
  defaultBranch: string;
  remoteId: number | null;
};

/** Rows one INSERT of tools holds: far below PostgreSQL's 65,535 parameters, and a statement of moderate size. */
const MCP_TOOL_INSERT_ROWS = 200;

/** A login's settings without its generation, and the generation beside them. */
const LOGIN_SETTINGS_COLUMNS = `settings - '${LOGIN_GENERATION_KEY}' AS settings,
            COALESCE(settings->>'${LOGIN_GENERATION_KEY}', '${INITIAL_LOGIN_GENERATION}') AS login_generation`;

const MCP_CONNECTION_COLUMNS = `${pickColumns(mcpConnections, MCP_CONNECTION_KEYS)}, ${LOGIN_SETTINGS_COLUMNS}`;

function newLoginGeneration(): string {
  return newId("logingen");
}

export async function listMcpConnections(
  pool: Queryable,
  options: CoveredScope,
): Promise<ScopedMcpConnectionRow[]> {
  const result = await pool.query<ScopedMcpConnectionRow>(
    `SELECT id, mcp_server_id, owner_scope, owner_id, guild_id, agent_id,
            account_hint, status, ciphertext, nonce, oauth_state, org_id,
            ${LOGIN_SETTINGS_COLUMNS}, created_at, updated_at, rotated_at
     FROM mcp_connections
     WHERE owner_scope = 'platform'
        OR (owner_scope = 'org' AND owner_id = $1)
        OR (owner_scope = 'guild' AND owner_id = $2)
        OR (owner_scope = 'agent' AND owner_id = $3)
     ORDER BY created_at`,
    [options.orgId ?? null, options.guildId ?? null, options.agentId ?? null],
  );
  return result.rows;
}

export async function getMcpConnection(
  pool: Queryable,
  connectionId: string,
): Promise<McpConnectionRow | null> {
  const result = await pool.query<McpConnectionRow>(
    `SELECT ${MCP_CONNECTION_COLUMNS}
     FROM mcp_connections
     WHERE id = $1`,
    [connectionId],
  );
  return result.rows[0] ?? null;
}

/** Connected GitHub logins on this organisation or on guilds the caller can see. */
export async function listVisibleGithubConnections(
  pool: Queryable,
  serverId: string,
  orgId: string,
  guildIds: string[],
): Promise<McpConnectionRow[]> {
  const result = await pool.query<McpConnectionRow>(
    `SELECT ${MCP_CONNECTION_COLUMNS}
     FROM mcp_connections
     WHERE mcp_server_id = $1
       AND status = 'connected'
       AND (
         (owner_scope = 'org' AND owner_id = $2)
         OR (owner_scope = 'guild' AND owner_id = ANY($3::text[]))
         OR (
           owner_scope = 'agent' AND owner_id IN (
             SELECT a.id FROM agents a WHERE a.guild_id = ANY($3::text[])
           )
         )
       )
     ORDER BY created_at`,
    [serverId, orgId, guildIds],
  );
  return result.rows;
}

export async function getMcpConnectionForOwner(
  pool: Queryable,
  serverId: string,
  ownerScope: string,
  ownerId: string | null,
): Promise<McpConnectionRow | null> {
  const result = await pool.query<McpConnectionRow>(
    `SELECT ${MCP_CONNECTION_COLUMNS}
     FROM mcp_connections
     WHERE mcp_server_id = $1 AND owner_scope = $2
       AND (
         ($2 = 'platform' AND owner_id IS NULL)
         OR owner_id = $3
       )`,
    [serverId, ownerScope, ownerId],
  );
  return result.rows[0] ?? null;
}

/** Stores a login of an owner on a connector, in place of the one the owner has, in a new generation. */
export async function connectMcp(
  pool: Queryable,
  connection: NewMcpConnection,
  now: Date,
): Promise<McpConnectionRow> {
  const oauthState = connection.oauthState ?? null;
  const settings = connection.settings === undefined ? null : formatJsonb(connection.settings);
  const bind = connection.bind ?? true;
  const status = connection.status ?? "pending";
  const accountHint = connection.accountHint ?? "";
  const [orgId, guildId, agentId] = ownerRefs(connection.ownerScope, connection.ownerId);
  return withTransaction(pool, async (client) => {
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM mcp_connections
       WHERE mcp_server_id = $1 AND owner_scope = $2
         AND (
           ($2 = 'platform' AND owner_id IS NULL)
           OR owner_id = $3
         )`,
      [connection.serverId, connection.ownerScope, connection.ownerId],
    );
    const existingId = existing.rows[0]?.id;
    let row: McpConnectionRow | null;
    if (existingId === undefined) {
      const inserted = await client.query<McpConnectionRow>(
        `INSERT INTO mcp_connections (
           id, mcp_server_id, owner_scope, owner_id,
           org_id, guild_id, agent_id,
           account_hint, status, ciphertext, nonce, oauth_state,
           created_at, updated_at, rotated_at, settings
         )
         VALUES (
           $1, $2, $3, $4, $5, $6, $7, $13, $12, $8, $9, $11, $10, $10, $10,
           COALESCE($14::jsonb, '{}'::jsonb) || jsonb_build_object('${LOGIN_GENERATION_KEY}', $15::text)
         )
         RETURNING ${MCP_CONNECTION_COLUMNS}`,
        [
          connection.connectionId,
          connection.serverId,
          connection.ownerScope,
          connection.ownerId,
          orgId,
          guildId,
          agentId,
          connection.ciphertext,
          connection.nonce,
          stamp(now),
          oauthState,
          status,
          accountHint,
          settings,
          newLoginGeneration(),
        ],
      );
      row = inserted.rows[0] ?? null;
    } else {
      const updated = await client.query<McpConnectionRow>(
        `UPDATE mcp_connections
         SET ciphertext = $2, nonce = $3, account_hint = $7,
             status = $6, oauth_state = $5,
             settings = COALESCE($8::jsonb, settings) || jsonb_build_object('${LOGIN_GENERATION_KEY}', $9::text),
             updated_at = $4, rotated_at = $4
         WHERE id = $1
         RETURNING ${MCP_CONNECTION_COLUMNS}`,
        [
          existingId,
          connection.ciphertext,
          connection.nonce,
          stamp(now),
          oauthState,
          status,
          accountHint,
          settings,
          newLoginGeneration(),
        ],
      );
      row = updated.rows[0] ?? null;
    }
    if (!row) {
      throw new RowMissing("mcp connection write failed");
    }
    if (bind) {
      await upsertMcpBinding(
        client,
        {
          bindingId: connection.bindingId,
          serverId: connection.serverId,
          ownerScope: connection.ownerScope,
          ownerId: connection.ownerId,
          connectionId: row.id,
        },
        now,
      );
    }
    return row;
  });
}

export async function bindMcpConnection(
  pool: Queryable,
  binding: McpConnectionBinding,
  now: Date,
): Promise<void> {
  await withTransaction(pool, async (client) => {
    await upsertMcpBinding(client, binding, now);
  });
}

export async function getMcpConnectionByOauthState(
  pool: Queryable,
  oauthState: string,
): Promise<McpConnectionRow | null> {
  const result = await pool.query<McpConnectionRow>(
    `SELECT ${MCP_CONNECTION_COLUMNS}
     FROM mcp_connections
     WHERE oauth_state = $1`,
    [oauthState],
  );
  return result.rows[0] ?? null;
}

/** The operator's most recent pending GitHub login, when GitHub's authorize hop omitted `state`. */
export async function getPendingGithubConnectionForUser(
  pool: Queryable,
  userId: string,
  serverId: string,
): Promise<McpConnectionRow | null> {
  const result = await pool.query<McpConnectionRow>(
    `SELECT ${MCP_CONNECTION_COLUMNS}
     FROM mcp_connections c
     WHERE c.mcp_server_id = $2
       AND c.status = 'pending'
       AND c.oauth_state IS NOT NULL
       AND (
         (c.owner_scope = 'org' AND EXISTS (
            SELECT 1 FROM org_members m
            WHERE m.org_id = c.owner_id AND m.user_id = $1
         ))
         OR
         (c.owner_scope = 'guild' AND EXISTS (
            SELECT 1 FROM org_members m
            JOIN guilds g ON g.id = c.owner_id
            WHERE m.org_id = g.org_id AND m.user_id = $1
         ))
         OR
         (c.owner_scope = 'agent' AND EXISTS (
            SELECT 1 FROM org_members m
            JOIN agents a ON a.id = c.owner_id
            JOIN guilds g ON g.id = a.guild_id
            WHERE m.org_id = g.org_id AND m.user_id = $1
         ))
       )
     ORDER BY c.updated_at DESC
     LIMIT 1`,
    [userId, serverId],
  );
  return result.rows[0] ?? null;
}

/** Stores a login's credentials and where its sign-in stands, in the generation it is in. */
export async function saveMcpConnection(
  pool: Queryable,
  connectionId: string,
  login: McpConnectionLogin,
  now: Date,
): Promise<McpConnectionRow | null> {
  const result = await pool.query<McpConnectionRow>(
    `UPDATE mcp_connections
     SET ciphertext = $2, nonce = $3, status = $4, account_hint = $5,
         oauth_state = $6, updated_at = $7, rotated_at = $7
     WHERE id = $1
     RETURNING ${MCP_CONNECTION_COLUMNS}`,
    [
      connectionId,
      login.ciphertext,
      login.nonce,
      login.status,
      login.accountHint,
      login.oauthState,
      stamp(now),
    ],
  );
  return result.rows[0] ?? null;
}

/** Stores the credentials an operator's sign-in gave a login, in a new generation. */
export async function saveMcpSignIn(
  pool: Queryable,
  connectionId: string,
  login: McpConnectionLogin,
  now: Date,
): Promise<McpConnectionRow | null> {
  const result = await pool.query<McpConnectionRow>(
    `UPDATE mcp_connections
     SET ciphertext = $2, nonce = $3, status = $4, account_hint = $5,
         oauth_state = $6, updated_at = $7, rotated_at = $7,
         settings = settings || jsonb_build_object('${LOGIN_GENERATION_KEY}', $8::text)
     WHERE id = $1
     RETURNING ${MCP_CONNECTION_COLUMNS}`,
    [
      connectionId,
      login.ciphertext,
      login.nonce,
      login.status,
      login.accountHint,
      login.oauthState,
      stamp(now),
      newLoginGeneration(),
    ],
  );
  return result.rows[0] ?? null;
}

/**
 * Stores the tokens a refresh of `refreshed` gave. A login that is gone, or whose generation is no
 * longer the one that was refreshed, is left as it is: null.
 */
export async function saveRefreshedMcpConnection(
  pool: Queryable,
  refreshed: Pick<McpConnectionRow, "id" | "login_generation">,
  login: McpConnectionLogin,
  now: Date,
): Promise<McpConnectionRow | null> {
  const result = await pool.query<McpConnectionRow>(
    `UPDATE mcp_connections
     SET ciphertext = $2, nonce = $3, status = $4, account_hint = $5,
         oauth_state = $6, updated_at = $7, rotated_at = $7
     WHERE id = $1
       AND COALESCE(settings->>'${LOGIN_GENERATION_KEY}', '${INITIAL_LOGIN_GENERATION}') = $8
     RETURNING ${MCP_CONNECTION_COLUMNS}`,
    [
      refreshed.id,
      login.ciphertext,
      login.nonce,
      login.status,
      login.accountHint,
      login.oauthState,
      stamp(now),
      refreshed.login_generation,
    ],
  );
  return result.rows[0] ?? null;
}

/**
 * Marks a login that stopped working disconnected, with its credentials and account hint kept. A
 * login that is gone, or whose generation is no longer `stopped`'s, is left as it is: null.
 */
export async function markMcpConnectionDisconnected(
  pool: Queryable,
  stopped: Pick<McpConnectionRow, "id" | "login_generation">,
  now: Date,
): Promise<McpConnectionRow | null> {
  const result = await pool.query<McpConnectionRow>(
    `UPDATE mcp_connections
     SET status = 'disconnected', oauth_state = NULL, updated_at = $2
     WHERE id = $1
       AND COALESCE(settings->>'${LOGIN_GENERATION_KEY}', '${INITIAL_LOGIN_GENERATION}') = $3
     RETURNING ${MCP_CONNECTION_COLUMNS}`,
    [stopped.id, stamp(now), stopped.login_generation],
  );
  return result.rows[0] ?? null;
}

/**
 * Stores a login's settings, with the status and the account hint the patch gives; an absent
 * status, or an absent or empty hint, keeps the stored one. The login stays in its generation, whatever
 * the settings say.
 */
export async function updateMcpConnectionSettings(
  pool: Queryable,
  connectionId: string,
  patch: McpConnectionSettingsPatch,
  now: Date,
): Promise<McpConnectionRow | null> {
  const result = await pool.query<McpConnectionRow>(
    `UPDATE mcp_connections
     SET settings = ($2::jsonb - '${LOGIN_GENERATION_KEY}')
           || jsonb_strip_nulls(jsonb_build_object('${LOGIN_GENERATION_KEY}', settings->'${LOGIN_GENERATION_KEY}')),
         status = COALESCE($4, status),
         account_hint = COALESCE(NULLIF($5, ''), account_hint),
         updated_at = $3
     WHERE id = $1
     RETURNING ${MCP_CONNECTION_COLUMNS}`,
    [
      connectionId,
      formatJsonb(patch.settings),
      stamp(now),
      patch.status ?? null,
      patch.account_hint ?? "",
    ],
  );
  return result.rows[0] ?? null;
}

/** Replaces the repositories a GitHub login's subscription agents clone, in its settings. */
export async function updateMcpConnectionGithubRepositories(
  pool: Queryable,
  connectionId: string,
  repositories: RepositorySelection[],
  now: Date,
): Promise<McpConnectionRow | null> {
  const result = await pool.query<McpConnectionRow>(
    `UPDATE mcp_connections
     SET settings = jsonb_set(settings, '{repositories}', $2::jsonb), updated_at = $3
     WHERE id = $1
     RETURNING ${MCP_CONNECTION_COLUMNS}`,
    [connectionId, formatJsonb(repositories), stamp(now)],
  );
  return result.rows[0] ?? null;
}

/** Replaces the guild_repositories rows that use this GitHub login, leaving anonymous ones. */
export async function replaceConnectionGuildRepositories(
  pool: Queryable,
  login: GuildRepositoryLogin,
  repositories: ConnectionGuildRepository[],
  now: Date,
): Promise<void> {
  const { connection_id: connectionId, guild_id: guildId } = login;
  await withTransaction(pool, async (client) => {
    await client.query(
      `DELETE FROM guild_repositories
       WHERE guild_id = $2 AND (connection_id = $1 OR name = ANY($3::text[]))`,
      [connectionId, guildId, repositories.map((item) => item.name)],
    );
    for (const repository of repositories) {
      await client.query(
        `INSERT INTO guild_repositories (id, guild_id, name, url, default_branch, provider, connection_id, remote_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'github', $6, $7, $8, $8)`,
        [
          repository.id,
          guildId,
          repository.name,
          repository.url,
          repository.defaultBranch,
          connectionId,
          repository.remoteId,
          stamp(now),
        ],
      );
    }
  });
}

/**
 * Records GitHub's id and current URL for the repository this login lists under `name`: on
 * the guild repositories that use the login and in the login's own selection.
 */
export async function recordGithubRepository(
  pool: Queryable,
  connectionId: string,
  repository: IdentifiedGithubRepository,
  now: Date,
): Promise<void> {
  const { name } = repository;
  await withTransaction(pool, async (client) => {
    await client.query(
      `UPDATE guild_repositories SET remote_id = $3, url = $4, updated_at = $5
       WHERE connection_id = $1 AND name = $2`,
      [connectionId, name, repository.remote_id, repository.url, stamp(now)],
    );
    const current = await client.query<{ repositories: RepositorySelection[] | null }>(
      "SELECT settings->'repositories' AS repositories FROM mcp_connections WHERE id = $1 FOR UPDATE",
      [connectionId],
    );
    const selected = current.rows[0]?.repositories ?? [];
    if (!selected.some((item) => item.name === name)) {
      return;
    }
    const next = selected.map((item) =>
      item.name === name ? { ...item, remote_id: repository.remote_id, url: repository.url } : item,
    );
    await client.query(
      "UPDATE mcp_connections SET settings = jsonb_set(settings, '{repositories}', $2::jsonb) WHERE id = $1",
      [connectionId, formatJsonb(next)],
    );
  });
}

export async function deleteMcpConnection(
  pool: Queryable,
  connectionId: string,
): Promise<DeletedMcpConnectionRow | null> {
  const result = await pool.query<DeletedMcpConnectionRow>(
    `DELETE FROM mcp_connections WHERE id = $1 RETURNING id`,
    [connectionId],
  );
  return result.rows[0] ?? null;
}

/** Deletes a login whose first sign-in failed. One whose generation is no longer `failed`'s is left as it is: null. */
export async function deleteNeverConnectedMcpConnection(
  pool: Queryable,
  failed: Pick<McpConnectionRow, "id" | "login_generation">,
): Promise<DeletedMcpConnectionRow | null> {
  const result = await pool.query<DeletedMcpConnectionRow>(
    `DELETE FROM mcp_connections
     WHERE id = $1
       AND COALESCE(settings->>'${LOGIN_GENERATION_KEY}', '${INITIAL_LOGIN_GENERATION}') = $2
     RETURNING id`,
    [failed.id, failed.login_generation],
  );
  return result.rows[0] ?? null;
}

/** How many logins to a server are not disconnected, at every scope. */
export async function countServerConnections(pool: Queryable, serverId: string): Promise<number> {
  const result = await pool.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM mcp_connections WHERE mcp_server_id = $1 AND status <> 'disconnected'`,
    [serverId],
  );
  return result.rows[0]?.count ?? 0;
}

/** Marks every login to a server disconnected, at every scope; returns how many it changed. */
export async function disconnectServerConnections(
  pool: Queryable,
  serverId: string,
  now = new Date(),
): Promise<number> {
  const result = await pool.query(
    `UPDATE mcp_connections
        SET status = 'disconnected', oauth_state = NULL, updated_at = $2
      WHERE mcp_server_id = $1 AND status <> 'disconnected'`,
    [serverId, now.toISOString()],
  );
  return result.rowCount ?? 0;
}

/** Whether a server the organisation can see lists a tool under this namespaced name. */
export async function isListedMcpTool(
  pool: Queryable,
  namespacedName: string,
  orgId: string | null,
): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM mcp_tools t JOIN connectors s ON s.id = t.mcp_server_id
     WHERE t.namespaced_name = $1 AND (s.owner_org_id IS NULL OR s.owner_org_id = $2)
     LIMIT 1`,
    [namespacedName, orgId],
  );
  return Boolean(result.rowCount);
}

export async function listMcpTools(pool: Queryable, connectionId: string): Promise<McpToolRow[]> {
  const result = await pool.query<McpToolRow>(
    `SELECT id, connection_id, mcp_server_id, remote_name, namespaced_name,
            description, input_schema, listed_at, read_only_hint, destructive_hint
     FROM mcp_tools
     WHERE connection_id = $1
     ORDER BY namespaced_name`,
    [connectionId],
  );
  return result.rows;
}

/** Inserts `tools`, at least one, as listed by `connection` at `now`, in one statement. Raises RowMissing when a row is not written. */
async function insertMcpTools(
  client: pg.PoolClient,
  connection: Pick<McpConnectionRow, "id" | "mcp_server_id">,
  tools: NewMcpTool[],
  now: Date,
): Promise<void> {
  const values: (string | boolean | null)[] = [connection.id, connection.mcp_server_id, stamp(now)];
  const rows = tools.map((tool) => {
    const id = values.length + 1;
    values.push(
      newId("tool"),
      tool.remote_name,
      tool.namespaced_name,
      tool.description,
      formatJsonb(tool.input_schema),
      tool.read_only_hint ?? null,
      tool.destructive_hint ?? null,
    );
    return `($${id}, $1, $2, $${id + 1}, $${id + 2}, $${id + 3}, $${id + 4}::jsonb, $3, $${id + 5}, $${id + 6})`;
  });
  const inserted = await client.query(
    `INSERT INTO mcp_tools (
       id, connection_id, mcp_server_id, remote_name, namespaced_name,
       description, input_schema, listed_at, read_only_hint, destructive_hint
     )
     VALUES ${rows.join(", ")}`,
    values,
  );
  if (inserted.rowCount !== tools.length) {
    throw new RowMissing("mcp tool insert failed");
  }
}

/**
 * Replaces a connection's stored tools with the ones `listing` holds, listed at `now`, and turns
 * off its `startOff` tools that have no binding at their owner. Both commit together: a failure,
 * or a row that is not written, leaves the stored tools and the bindings as they were.
 */
export async function storeMcpToolListing(
  pool: Queryable,
  connectionId: string,
  listing: McpToolListing,
  now: Date,
): Promise<void> {
  const { tools, startOff } = listing;
  await withTransaction(pool, async (client) => {
    const connection = await client.query<{ id: string; mcp_server_id: string }>(
      `SELECT id, mcp_server_id FROM mcp_connections WHERE id = $1 FOR UPDATE`,
      [connectionId],
    );
    const conn = connection.rows[0] ?? null;
    if (!conn) {
      throw new RowMissing("mcp connection not found");
    }
    await client.query(`DELETE FROM mcp_tools WHERE connection_id = $1`, [connectionId]);
    for (let start = 0; start < tools.length; start += MCP_TOOL_INSERT_ROWS) {
      await insertMcpTools(client, conn, tools.slice(start, start + MCP_TOOL_INSERT_ROWS), now);
    }
    if (startOff !== null) {
      await insertToolOffBindingsIfAbsent(client, startOff.owner, startOff.namespacedNames, now);
    }
  });
}

/** Marks every listing of a server's tools stale, so each login lists them again on its next use. */
export async function expireMcpTools(pool: Queryable, serverId: string): Promise<void> {
  await pool.query(`UPDATE mcp_tools SET listed_at = 'epoch' WHERE mcp_server_id = $1`, [serverId]);
}
