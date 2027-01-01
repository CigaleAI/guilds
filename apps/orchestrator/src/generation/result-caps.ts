import type { ToolResultLimitRow } from "../db/tool-result-limits.js";
import type { RunMcpConnection } from "../db/schema/index.js";
import { REGISTRY } from "../toolbox/index.js";
import type { ToolResultCaps } from "../toolbox/result-caps.js";

/** The limits an organisation holds when a generation starts: its own, and each it sets for a catalog entry. */
export type OrgToolResultLimits = {
  organisation: number;
  entries: ReadonlyArray<Pick<ToolResultLimitRow, "catalog_kind" | "catalog_id" | "max_bytes">>;
};

/** The key a limit is looked up by: its entry's kind and its name. */
function entryKey(kind: ToolResultLimitRow["catalog_kind"], id: string): string {
  return `${kind}\0${id}`;
}

/**
 * The cap of each tool of `connection` that has one in `limits`: the tool's own limit, else its
 * connector's. A name the native registry owns is a native tool and is left out.
 */
function connectionToolCaps(limits: ReadonlyMap<string, number>, connection: RunMcpConnection): Array<[string, number]> {
  const connector = limits.get(entryKey("mcp", connection.server_id));
  return connection.tools.flatMap((tool): Array<[string, number]> => {
    const cap = limits.get(entryKey("mcp_tool", tool.name)) ?? connector;
    return cap === undefined || tool.name in REGISTRY ? [] : [[tool.name, cap]];
  });
}

/**
 * The caps a generation cuts its tool results at, from its organisation's `limits` and the
 * connections its run reaches, `mcp`. A native tool takes its own limit. A connection tool takes
 * its own, else its connector's. Every other tool, and a tool with no limit, takes the
 * organisation's.
 */
export function generationResultCaps(limits: OrgToolResultLimits, mcp: RunMcpConnection[]): ToolResultCaps {
  const set = new Map(limits.entries.map((entry) => [entryKey(entry.catalog_kind, entry.catalog_id), entry.max_bytes]));
  const native = limits.entries
    .filter((entry) => entry.catalog_kind === "native_tool")
    .map((entry): [string, number] => [entry.catalog_id, entry.max_bytes]);
  return {
    organisation: limits.organisation,
    tools: new Map([...mcp.flatMap((connection) => connectionToolCaps(set, connection)), ...native]),
  };
}
