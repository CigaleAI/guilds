import type { InferSelectModel } from "drizzle-orm";
import { pickColumns } from "./columns.js";
import { RowMissing } from "./errors.js";
import { type Queryable, stamp } from "./pg.js";
import { orgs, orgToolResultLimits } from "./schema/index.js";

/** The byte cap an organisation sets for the results of one catalog entry. */
export type ToolResultLimitRow = InferSelectModel<typeof orgToolResultLimits>;

/** The entry a limit is set for: the organisation, and the catalog entry as a binding names it. */
export type ToolResultLimitKey = Pick<ToolResultLimitRow, "org_id" | "catalog_kind" | "catalog_id">;

/** A limit as it is written: its entry, the connector it belongs to, its cap, and who set it. */
export type ToolResultLimitWrite = Omit<ToolResultLimitRow, "updated_at">;

const LIMIT_COLUMNS = pickColumns(orgToolResultLimits, [
  "org_id",
  "catalog_kind",
  "catalog_id",
  "mcp_server_id",
  "max_bytes",
  "updated_at",
  "updated_by_id",
  "updated_by_name",
]);

/** The byte cap the organisation's tool results are cut at; null when there is no such organisation. */
export async function getOrgToolResultMaxBytes(pool: Queryable, orgId: string): Promise<number | null> {
  const result = await pool.query<Pick<InferSelectModel<typeof orgs>, "tool_result_max_bytes">>(
    `SELECT tool_result_max_bytes FROM orgs WHERE id = $1`,
    [orgId],
  );
  return result.rows[0]?.tool_result_max_bytes ?? null;
}

/** Every limit the organisation sets for a catalog entry, by kind then name. */
export async function listToolResultLimits(pool: Queryable, orgId: string): Promise<ToolResultLimitRow[]> {
  const result = await pool.query<ToolResultLimitRow>(
    `SELECT ${LIMIT_COLUMNS}
       FROM org_tool_result_limits
      WHERE org_id = $1
      ORDER BY catalog_kind, catalog_id`,
    [orgId],
  );
  return result.rows;
}

/** The limit the organisation sets for the entry, locked for the rest of the transaction `db` runs; null when it sets none. */
export async function lockToolResultLimit(db: Queryable, key: ToolResultLimitKey): Promise<ToolResultLimitRow | null> {
  const result = await db.query<ToolResultLimitRow>(
    `SELECT ${LIMIT_COLUMNS}
       FROM org_tool_result_limits
      WHERE org_id = $1 AND catalog_kind = $2 AND catalog_id = $3
        FOR UPDATE`,
    [key.org_id, key.catalog_kind, key.catalog_id],
  );
  return result.rows[0] ?? null;
}

/** Sets the organisation's limit for an entry, replacing the one it has. */
export async function upsertToolResultLimit(
  db: Queryable,
  limit: ToolResultLimitWrite,
  now: Date,
): Promise<ToolResultLimitRow> {
  const result = await db.query<ToolResultLimitRow>(
    `INSERT INTO org_tool_result_limits (
       org_id, catalog_kind, catalog_id, mcp_server_id, max_bytes, updated_at, updated_by_id, updated_by_name
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (org_id, catalog_kind, catalog_id) DO UPDATE
       SET mcp_server_id = EXCLUDED.mcp_server_id,
           max_bytes = EXCLUDED.max_bytes,
           updated_at = EXCLUDED.updated_at,
           updated_by_id = EXCLUDED.updated_by_id,
           updated_by_name = EXCLUDED.updated_by_name
     RETURNING ${LIMIT_COLUMNS}`,
    [
      limit.org_id,
      limit.catalog_kind,
      limit.catalog_id,
      limit.mcp_server_id,
      limit.max_bytes,
      stamp(now),
      limit.updated_by_id,
      limit.updated_by_name,
    ],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new RowMissing("tool result limit upsert failed");
  }
  return row;
}

/** Removes the organisation's limit for an entry; null when it set none. */
export async function deleteToolResultLimit(db: Queryable, key: ToolResultLimitKey): Promise<ToolResultLimitRow | null> {
  const result = await db.query<ToolResultLimitRow>(
    `DELETE FROM org_tool_result_limits
      WHERE org_id = $1 AND catalog_kind = $2 AND catalog_id = $3
      RETURNING ${LIMIT_COLUMNS}`,
    [key.org_id, key.catalog_kind, key.catalog_id],
  );
  return result.rows[0] ?? null;
}
