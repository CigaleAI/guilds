import type { BindingTarget, CatalogKind, ToolResultLimits } from "../../api/types/access";

/** The sizes a tool result limit is set in: the organisation's default, and the most any limit allows. */
export const TOOL_RESULT_DEFAULT_KB = 64;
export const TOOL_RESULT_CEILING_KB = 256;

/** Where the limit an item runs under comes from: its own, its connector's, the organisation's, or a cap fixed for the item. */
export type LimitSource = "tool" | "connector" | "organisation" | "fixed";

/** The limit a catalog item runs under, and where it comes from. */
export type EffectiveLimit = { maxBytes: number; source: LimitSource };

/** The limit the organisation sets for the item itself; null when it sets none. */
export function ownLimit(limits: ToolResultLimits, target: BindingTarget): number | null {
  const found = limits.limits.find(
    (limit) => limit.catalog_kind === target.kind && limit.catalog_id === target.id,
  );
  return found?.max_bytes ?? null;
}

/** The cap fixed for the item, which then takes no limit; null when it has none. */
export function fixedLimit(limits: ToolResultLimits, target: BindingTarget): number | null {
  const found = limits.fixed.find(
    (limit) => limit.catalog_kind === target.kind && limit.catalog_id === target.id,
  );
  return found?.max_bytes ?? null;
}

/**
 * The limit an item runs under: the cap fixed for it, else its own, else for a connector's tool
 * its connector's, `connectorId`, else the organisation's.
 */
export function effectiveLimit(
  limits: ToolResultLimits,
  target: BindingTarget,
  connectorId?: string,
): EffectiveLimit {
  const fixed = fixedLimit(limits, target);
  if (fixed !== null) {
    return { maxBytes: fixed, source: "fixed" };
  }
  const own = ownLimit(limits, target);
  if (own !== null) {
    return { maxBytes: own, source: target.kind === "mcp" ? "connector" : "tool" };
  }
  const connector =
    target.kind === "mcp_tool" && connectorId !== undefined
      ? ownLimit(limits, { kind: "mcp", id: connectorId })
      : null;
  return connector === null
    ? { maxBytes: limits.default, source: "organisation" }
    : { maxBytes: connector, source: "connector" };
}

/** A limit in bytes as its field and its caption show it, in KB. */
export function limitKb(bytes: number): string {
  return String(bytes / 1024);
}

const sourceWords: Record<LimitSource, string> = {
  tool: "set on the tool",
  connector: "set on the connector",
  organisation: "the organisation's",
  fixed: "fixed for this tool",
};

/** The line under an item that says the limit it runs under and where it comes from. */
export function limitCaption(limit: EffectiveLimit): string {
  return `Results up to ${limitKb(limit.maxBytes)} KB, ${sourceWords[limit.source]}`;
}

/** The least a limit of an item of `kind` may be, in KB; `org` is the organisation's own limit. */
export function limitFloorKb(kind: CatalogKind | "org"): number {
  return kind === "mcp" || kind === "mcp_tool" ? 4 : TOOL_RESULT_DEFAULT_KB;
}

/** The bytes a limit typed in KB sets; null when it is not a whole number of bytes in the range of `kind`. */
export function limitBytes(kind: CatalogKind | "org", typed: string): number | null {
  const kb = Number(typed);
  const bytes = kb * 1024;
  const inRange = kb >= limitFloorKb(kind) && kb <= TOOL_RESULT_CEILING_KB;
  return typed.trim() !== "" && Number.isInteger(bytes) && inRange ? bytes : null;
}

/** Why a limit typed in KB cannot be saved for an item of `kind`; undefined when it can. */
export function limitProblem(kind: CatalogKind | "org", typed: string): string | undefined {
  return limitBytes(kind, typed) === null
    ? `From ${limitFloorKb(kind)} to ${TOOL_RESULT_CEILING_KB} KB.`
    : undefined;
}
