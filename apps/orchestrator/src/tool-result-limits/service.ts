import type { CatalogKind } from "../access/index.js";
import { getMcpServer } from "../connectors/servers.js";
import { recordChangeIfAny } from "../db/config-changes.js";
import { getListedMcpToolServerId } from "../db/mcp.js";
import { lockOrg } from "../db/orgs.js";
import { type Queryable, withTransaction } from "../db/pg.js";
import {
  deleteToolResultLimit,
  listToolResultLimits,
  lockToolResultLimit,
  upsertToolResultLimit,
  type ToolResultLimitKey,
} from "../db/tool-result-limits.js";
import type { UserRow } from "../db/users.js";
import { TOOL_RESULT_MAX_BYTES_CEILING } from "../db/schema/index.js";
import { formatKilobytes } from "../lib/bytes.js";
import { userActor } from "../lib/change-actor.js";
import { serverVisible } from "../mcp/visibility.js";
import { requireMembership, requireOrgManager } from "../organisations/service.js";
import { assertToolResultLimitAllowed, type OrgPolicy } from "../policy/index.js";
import {
  fixedToolResultCaps,
  hasFixedToolResultCap,
  isCatalogNativeTool,
  limitCatalogKind,
  toolResultLimitChange,
  toolResultLimitItem,
  ToolResultLimitError,
  validateToolResultLimit,
  type ToolResultLimitItem,
  type ToolResultLimitsView,
} from "./index.js";

/** A catalog entry as a route names it, before it is checked: its kind and its name as a binding names it. */
export type LimitEntryRef = { orgId: string; kind: string; id: string };

/** What a limit is set with: the database, and the organisation policy that gives its ceiling. */
export type ToolResultLimitServices = { db: Queryable; policy: OrgPolicy };

const ENTRY_NOT_FOUND = "catalog entry not found";

/**
 * The connector a limit for the entry belongs to: the connector itself, the one that lists the
 * tool, or none for a native tool. An entry the organisation cannot use is a 404.
 */
async function resolveEntryConnector(
  db: Queryable,
  orgId: string,
  kind: CatalogKind,
  id: string,
): Promise<string | null> {
  if (kind === "native_tool") {
    if (!isCatalogNativeTool(id)) {
      throw new ToolResultLimitError(404, ENTRY_NOT_FOUND);
    }
    if (hasFixedToolResultCap(kind, id)) {
      throw new ToolResultLimitError(422, `${id} takes no limit: its results are cut at a fixed ${formatKilobytes(TOOL_RESULT_MAX_BYTES_CEILING)}`);
    }
    return null;
  }
  const serverId = kind === "mcp" ? id : await getListedMcpToolServerId(db, id, orgId);
  const server = serverId === null ? null : await getMcpServer(db, serverId);
  if (server === null || !serverVisible(server, orgId)) {
    throw new ToolResultLimitError(404, ENTRY_NOT_FOUND);
  }
  return server.id;
}

/** The organisation's tool result limits, for any of its members. */
export async function listOrgToolResultLimits(db: Queryable, user: UserRow, orgId: string): Promise<ToolResultLimitsView> {
  const membership = await requireMembership(db, orgId, user.id);
  const rows = await listToolResultLimits(db, membership.id);
  return { default: membership.tool_result_max_bytes, limits: rows.map(toolResultLimitItem), fixed: fixedToolResultCaps() };
}

/**
 * Sets the organisation's limit for a catalog entry it can use to `bytes`, for an owner or admin,
 * and logs the change against them. A value out of the entry's range is a 422, and one above what
 * the organisation's policy allows is refused by it.
 */
export async function setToolResultLimit(
  services: ToolResultLimitServices,
  user: UserRow,
  entry: LimitEntryRef,
  bytes: number,
): Promise<ToolResultLimitItem> {
  const { db, policy } = services;
  const orgId = (await requireOrgManager(db, entry.orgId, user.id)).id;
  const kind = limitCatalogKind(entry.kind);
  const serverId = await resolveEntryConnector(db, orgId, kind, entry.id);
  const maxBytes = validateToolResultLimit(kind, bytes);
  await assertToolResultLimitAllowed(policy, orgId, maxBytes);
  const key: ToolResultLimitKey = { org_id: orgId, catalog_kind: kind, catalog_id: entry.id };
  return withTransaction(db, async (client) => {
    await lockOrg(client, orgId);
    const before = await lockToolResultLimit(client, key);
    const row = await upsertToolResultLimit(
      client,
      { ...key, mcp_server_id: serverId, max_bytes: maxBytes, updated_by_id: user.id, updated_by_name: user.name },
      new Date(),
    );
    await recordChangeIfAny(client, userActor(user), toolResultLimitChange(key, before?.max_bytes ?? null, maxBytes));
    return toolResultLimitItem(row);
  });
}

/**
 * Removes the organisation's limit for a catalog entry, for an owner or admin, and logs the
 * change against them; the entry then takes the limit above it. A limit that is not set is a 404.
 */
export async function removeToolResultLimit(db: Queryable, user: UserRow, entry: LimitEntryRef): Promise<void> {
  const orgId = (await requireOrgManager(db, entry.orgId, user.id)).id;
  const key: ToolResultLimitKey = { org_id: orgId, catalog_kind: limitCatalogKind(entry.kind), catalog_id: entry.id };
  await withTransaction(db, async (client) => {
    const row = await deleteToolResultLimit(client, key);
    if (row === null) {
      throw new ToolResultLimitError(404, "tool result limit not found");
    }
    await recordChangeIfAny(client, userActor(user), toolResultLimitChange(key, row.max_bytes, null));
  });
}
