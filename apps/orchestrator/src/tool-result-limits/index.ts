import { isCatalogKind, type CatalogKind } from "../access/index.js";
import type { ConfigChange } from "../db/config-changes.js";
import { DEFAULT_TOOL_RESULT_MAX_BYTES, TOOL_RESULT_MAX_BYTES_CEILING } from "../db/schema/index.js";
import type { ToolResultLimitKey, ToolResultLimitRow } from "../db/tool-result-limits.js";
import { formatKilobytes } from "../lib/bytes.js";
import { NATIVE_TOOLS } from "../seed/catalog.js";
import { hasFixedResultCap } from "../toolbox/result-caps.js";

/**
 * The tool result limits an organisation sets for catalog entries: a native tool the binding
 * catalog holds, a connector, or one tool of a connector. A native tool is built for results of
 * 64 KB, so its limit goes up from there; a connector's and a connector tool's go down to 4 KB.
 * A native tool whose cap is fixed takes none.
 */

/** The least a connector's limit, and a connector tool's, may be, in bytes. */
export const CONNECTOR_TOOL_RESULT_FLOOR_BYTES = 4 * 1024;

/** A refused tool result limit, with the HTTP status it answers with. */
export class ToolResultLimitError extends Error {
  status: 404 | 422;

  constructor(status: 404 | 422, message: string) {
    super(message);
    this.name = "ToolResultLimitError";
    this.status = status;
  }
}

/** The least a limit of an entry of `kind` may be, in bytes. */
export function toolResultFloor(kind: CatalogKind): number {
  return kind === "native_tool" ? DEFAULT_TOOL_RESULT_MAX_BYTES : CONNECTOR_TOOL_RESULT_FLOOR_BYTES;
}

/** The kind of catalog entry a limit is set for, as a route names it; any other name is a 404. */
export function limitCatalogKind(kind: string): CatalogKind {
  if (!isCatalogKind(kind)) {
    throw new ToolResultLimitError(404, "catalog entry not found");
  }
  return kind;
}

/** Whether `name` is a native tool the binding catalog holds. */
export function isCatalogNativeTool(name: string): boolean {
  return NATIVE_TOOLS.some((tool) => tool === name);
}

/**
 * Whether the native tool `name` has a fixed cap: an objective tool, whose results are cut at the
 * highest cap whatever the organisation sets, so it takes no limit.
 */
export function hasFixedToolResultCap(kind: CatalogKind, name: string): boolean {
  return kind === "native_tool" && hasFixedResultCap(name);
}

/** The native tools whose cap is fixed, each with its cap, as the API shows them. */
export function fixedToolResultCaps(): ToolResultLimitItem[] {
  return NATIVE_TOOLS.filter(hasFixedResultCap).map((name) => ({
    catalog_kind: "native_tool",
    catalog_id: name,
    max_bytes: TOOL_RESULT_MAX_BYTES_CEILING,
  }));
}

/** A limit in bytes for an entry of `kind`, checked: a whole number in the kind's range. */
export function validateToolResultLimit(kind: CatalogKind, bytes: number): number {
  const floor = toolResultFloor(kind);
  if (!Number.isInteger(bytes) || bytes < floor || bytes > TOOL_RESULT_MAX_BYTES_CEILING) {
    throw new ToolResultLimitError(
      422,
      `max_bytes must be a whole number from ${floor} to ${TOOL_RESULT_MAX_BYTES_CEILING}`,
    );
  }
  return bytes;
}

/** A limit as the API shows it: its entry and its cap. */
export type ToolResultLimitItem = Pick<ToolResultLimitRow, "catalog_kind" | "catalog_id" | "max_bytes">;

/**
 * An organisation's limits as the API shows them: its own, each it sets for a catalog entry, and
 * the cap of each entry that takes no limit because its cap is fixed.
 */
export type ToolResultLimitsView = { default: number; limits: ToolResultLimitItem[]; fixed: ToolResultLimitItem[] };

export function toolResultLimitItem(row: ToolResultLimitRow): ToolResultLimitItem {
  return { catalog_kind: row.catalog_kind, catalog_id: row.catalog_id, max_bytes: row.max_bytes };
}

/** The word a change's summary calls each kind of catalog entry by. */
const KIND_WORDS: Record<CatalogKind, string> = {
  native_tool: "tool",
  mcp: "connector",
  mcp_tool: "tool",
};

/**
 * The change-log entry for an entry's limit set from `before` to `after` bytes, where null is no
 * limit of its own; null when nothing changed.
 */
export function toolResultLimitChange(
  key: ToolResultLimitKey,
  before: number | null,
  after: number | null,
): ConfigChange | null {
  if (before === after) {
    return null;
  }
  const entry = `${KIND_WORDS[key.catalog_kind]} ${key.catalog_id}`;
  return {
    orgId: key.org_id,
    targetKind: "tool_result_limit",
    targetId: key.catalog_id,
    operation: after === null ? "delete" : before === null ? "create" : "update",
    summary:
      after === null
        ? `Removed the tool result limit of ${entry}`
        : `Set the tool result limit of ${entry} to ${formatKilobytes(after)}`,
  };
}
