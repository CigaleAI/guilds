import type { InferSelectModel } from "drizzle-orm";
import type pg from "pg";
import { newId } from "../lib/ids.js";
import { pickColumns, ownerRefs } from "./columns.js";
import { RowMissing } from "./errors.js";
import { type Queryable, stamp } from "./pg.js";
import { bindings } from "./schema/index.js";

export type BindingKey = {
  catalogKind: string;
  catalogId: string;
  scope: string;
  scopeId: string | null;
};

const BINDING_KEYS = [
  "id",
  "catalog_kind",
  "catalog_id",
  "scope",
  "scope_id",
  "enabled",
  "connection_id",
  "created_at",
  "updated_at",
] as const;

export type BindingRow = Pick<InferSelectModel<typeof bindings>, (typeof BINDING_KEYS)[number]>;

export type DeletedBindingRow = Pick<BindingRow, "id" | "enabled">;

export type NewBinding = BindingKey & {
  bindingId: string;
  enabled: boolean;
};

export type Binding = NewBinding & {
  connectionId: string | null;
};

export type PlatformBinding = {
  bindingId: string;
  catalogKind: string;
  catalogId: string;
  enabled: boolean;
  connectionId: string | null;
};

/** A binding of an MCP server, at its owner's scope, to one of its logins. */
export type McpConnectionBinding = {
  bindingId: string;
  serverId: string;
  ownerScope: string;
  ownerId: string | null;
  connectionId: string;
};

const BINDING_COLUMNS = pickColumns(bindings, BINDING_KEYS);

/** The organisation, guild, and agent whose rows a lookup covers beside the platform's; an absent one covers none. */
export type CoveredScope = {
  orgId?: string | null;
  guildId?: string | null;
  agentId?: string | null;
};

export async function listBindingsCovering(
  pool: Queryable,
  options: CoveredScope,
): Promise<BindingRow[]> {
  const result = await pool.query<BindingRow>(
    `SELECT ${BINDING_COLUMNS}
     FROM bindings
     WHERE scope = 'platform'
        OR (scope = 'org' AND scope_id = $1)
        OR (scope = 'guild' AND scope_id = $2)
        OR (scope = 'agent' AND scope_id = $3)
     ORDER BY created_at`,
    [options.orgId ?? null, options.guildId ?? null, options.agentId ?? null],
  );
  return result.rows;
}

export async function listBindingsForConnection(
  pool: Queryable,
  connectionId: string,
): Promise<BindingRow[]> {
  const result = await pool.query<BindingRow>(
    `SELECT ${BINDING_COLUMNS}
     FROM bindings
     WHERE connection_id = $1
     ORDER BY created_at`,
    [connectionId],
  );
  return result.rows;
}

export async function getBinding(pool: Queryable, key: BindingKey): Promise<BindingRow | null> {
  const result =
    key.scope === "platform"
      ? await pool.query<BindingRow>(
          `SELECT ${BINDING_COLUMNS}
           FROM bindings
           WHERE catalog_kind = $1 AND catalog_id = $2 AND scope = 'platform'`,
          [key.catalogKind, key.catalogId],
        )
      : await pool.query<BindingRow>(
          `SELECT ${BINDING_COLUMNS}
           FROM bindings
           WHERE catalog_kind = $1 AND catalog_id = $2
             AND scope = $3 AND scope_id = $4`,
          [key.catalogKind, key.catalogId, key.scope, key.scopeId],
        );
  return result.rows[0] ?? null;
}

/**
 * Turns off, at `owner`, each of the MCP tools `namespacedNames` that has no binding there; a
 * binding already there stays as it is, on or off. Raises RowMissing when a tool still has none.
 */
export async function insertToolOffBindingsIfAbsent(
  pool: Queryable,
  owner: Pick<BindingKey, "scope" | "scopeId">,
  namespacedNames: string[],
  now: Date,
): Promise<void> {
  if (namespacedNames.length === 0) {
    return;
  }
  const [orgId, guildId, agentId] = ownerRefs(owner.scope, owner.scopeId);
  await pool.query(
    `INSERT INTO bindings (
       id, catalog_kind, catalog_id, scope, scope_id,
       org_id, guild_id, agent_id, enabled, connection_id,
       created_at, updated_at
     )
     SELECT tool.id, 'mcp_tool', tool.namespaced_name, $3, $4, $5, $6, $7, FALSE, NULL, $8, $8
     FROM unnest($1::text[], $2::text[]) AS tool(id, namespaced_name)
     ON CONFLICT DO NOTHING`,
    [
      namespacedNames.map(() => newId("bind")),
      namespacedNames,
      owner.scope,
      owner.scopeId,
      orgId,
      guildId,
      agentId,
      stamp(now),
    ],
  );
  // The rows inserted do not tell a tool already bound from one whose row was not written.
  const unbound = await pool.query(
    `SELECT 1 FROM unnest($1::text[]) AS tool(namespaced_name)
     WHERE NOT EXISTS (
       SELECT 1 FROM bindings
       WHERE catalog_kind = 'mcp_tool' AND catalog_id = tool.namespaced_name
         AND scope = $2 AND ($2 = 'platform' OR scope_id = $3)
     )
     LIMIT 1`,
    [namespacedNames, owner.scope, owner.scopeId],
  );
  if (unbound.rows.length > 0) {
    throw new RowMissing("binding insert failed");
  }
}

/** A scope's binding of one catalog entry, locked for the rest of the transaction `db` runs. */
export async function lockBinding(db: Queryable, key: BindingKey): Promise<DeletedBindingRow | null> {
  const result = await db.query<DeletedBindingRow>(
    `SELECT id, enabled FROM bindings
     WHERE catalog_kind = $1 AND catalog_id = $2
       AND scope = $3 AND scope_id = $4
     FOR UPDATE`,
    [key.catalogKind, key.catalogId, key.scope, key.scopeId],
  );
  return result.rows[0] ?? null;
}

export async function insertBinding(db: Queryable, binding: Binding, now: Date): Promise<BindingRow> {
  const { bindingId, catalogKind, catalogId, scope, scopeId, enabled, connectionId } = binding;
  const [orgId, guildId, agentId] = ownerRefs(scope, scopeId);
  const inserted = await db.query<BindingRow>(
    `INSERT INTO bindings (
       id, catalog_kind, catalog_id, scope, scope_id,
       org_id, guild_id, agent_id, enabled, connection_id,
       created_at, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
     RETURNING ${BINDING_COLUMNS}`,
    [
      bindingId,
      catalogKind,
      catalogId,
      scope,
      scopeId,
      orgId,
      guildId,
      agentId,
      enabled,
      connectionId,
      stamp(now),
    ],
  );
  const row = inserted.rows[0] ?? null;
  if (!row) {
    throw new RowMissing("binding insert failed");
  }
  return row;
}

/** What a binding's update sets: whether it is on, and the login a connector's binding uses. */
export type BindingState = Pick<Binding, "enabled" | "connectionId">;

export async function updateBinding(
  db: Queryable,
  bindingId: string,
  state: BindingState,
  now: Date,
): Promise<BindingRow> {
  const updated = await db.query<BindingRow>(
    `UPDATE bindings
     SET enabled = $2, connection_id = $3, updated_at = $4
     WHERE id = $1
     RETURNING ${BINDING_COLUMNS}`,
    [bindingId, state.enabled, state.connectionId, stamp(now)],
  );
  const row = updated.rows[0] ?? null;
  if (!row) {
    throw new RowMissing("binding update failed");
  }
  return row;
}

export async function upsertPlatformBinding(
  pool: Queryable,
  binding: PlatformBinding,
  now: Date,
): Promise<BindingRow> {
  const { bindingId, catalogKind, catalogId, enabled, connectionId } = binding;
  const existing = await pool.query<{ id: string }>(
    `SELECT id FROM bindings
     WHERE catalog_kind = $1 AND catalog_id = $2 AND scope = 'platform'`,
    [catalogKind, catalogId],
  );
  const found = existing.rows[0] ?? null;
  if (found === null) {
    const inserted = await pool.query<BindingRow>(
      `INSERT INTO bindings (
         id, catalog_kind, catalog_id, scope, scope_id, enabled,
         connection_id, created_at, updated_at
       )
       VALUES ($1, $2, $3, 'platform', NULL, $4, $5, $6, $6)
       RETURNING ${BINDING_COLUMNS}`,
      [bindingId, catalogKind, catalogId, enabled, connectionId, stamp(now)],
    );
    const row = inserted.rows[0] ?? null;
    if (!row) {
      throw new RowMissing("platform binding insert failed");
    }
    return row;
  }
  const updated = await pool.query<BindingRow>(
    `UPDATE bindings
     SET enabled = $2, connection_id = $3, updated_at = $4
     WHERE id = $1
     RETURNING ${BINDING_COLUMNS}`,
    [found.id, enabled, connectionId, stamp(now)],
  );
  const row = updated.rows[0] ?? null;
  if (!row) {
    throw new RowMissing("platform binding update failed");
  }
  return row;
}

export async function deleteBinding(pool: Queryable, key: BindingKey): Promise<DeletedBindingRow | null> {
  const { catalogKind, catalogId, scope, scopeId } = key;
  const result =
    scope === "platform"
      ? await pool.query<DeletedBindingRow>(
          `DELETE FROM bindings
           WHERE catalog_kind = $1 AND catalog_id = $2 AND scope = 'platform'
           RETURNING id, enabled`,
          [catalogKind, catalogId],
        )
      : await pool.query<DeletedBindingRow>(
          `DELETE FROM bindings
           WHERE catalog_kind = $1 AND catalog_id = $2
             AND scope = $3 AND scope_id = $4
           RETURNING id, enabled`,
          [catalogKind, catalogId, scope, scopeId],
        );
  return result.rows[0] ?? null;
}

export async function upsertMcpBinding(
  client: pg.PoolClient,
  binding: McpConnectionBinding,
  now: Date,
): Promise<void> {
  const { bindingId, serverId, ownerScope, ownerId, connectionId } = binding;
  const [orgId, guildId, agentId] = ownerRefs(ownerScope, ownerId);
  if (ownerScope === "platform") {
    const lookup = await client.query<{ id: string }>(
      `SELECT id FROM bindings
       WHERE catalog_kind = 'mcp' AND catalog_id = $1
         AND scope = 'platform'`,
      [serverId],
    );
    const existing = lookup.rows[0] ?? null;
    if (existing === null) {
      await client.query(
        `INSERT INTO bindings (
           id, catalog_kind, catalog_id, scope, scope_id, enabled,
           connection_id, created_at, updated_at
         )
         VALUES ($1, 'mcp', $2, 'platform', NULL, TRUE, $3, $4, $4)`,
        [bindingId, serverId, connectionId, stamp(now)],
      );
      return;
    }
    await client.query(
      `UPDATE bindings
       SET enabled = TRUE, connection_id = $2, updated_at = $3
       WHERE id = $1`,
      [existing.id, connectionId, stamp(now)],
    );
    return;
  }
  const lookup = await client.query<{ id: string }>(
    `SELECT id FROM bindings
     WHERE catalog_kind = 'mcp' AND catalog_id = $1
       AND scope = $2 AND scope_id = $3`,
    [serverId, ownerScope, ownerId],
  );
  const existing = lookup.rows[0] ?? null;
  if (existing === null) {
    await client.query(
      `INSERT INTO bindings (
         id, catalog_kind, catalog_id, scope, scope_id,
         org_id, guild_id, agent_id, enabled, connection_id,
         created_at, updated_at
       )
       VALUES (
         $1, 'mcp', $2, $3, $4, $5, $6, $7, TRUE, $8, $9, $9
       )`,
      [bindingId, serverId, ownerScope, ownerId, orgId, guildId, agentId, connectionId, stamp(now)],
    );
    return;
  }
  await client.query(
    `UPDATE bindings
     SET enabled = TRUE, connection_id = $2, updated_at = $3
     WHERE id = $1`,
    [existing.id, connectionId, stamp(now)],
  );
}
