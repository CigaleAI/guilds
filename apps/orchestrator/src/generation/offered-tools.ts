import { isDeepStrictEqual } from "node:util";
import { enabledToolNames, resolvedTools, type ResolvableBinding } from "../access/index.js";
import type { AgentConfig, RunMcpConnection, RunScriptSnapshot } from "../db/schema/index.js";
import type { RunRow } from "../db/runs.js";
import type { FunctionTool } from "../lib/tool-schema.js";
import { isRenamedRoutineTool, offeredToolName } from "../seed/catalog.js";
import { REGISTRY } from "../toolbox/index.js";
import { offeredToolNames } from "../toolbox/offered.js";
import { firstClassScriptSchemas } from "../toolbox/script.js";

/**
 * The tools a generation offers: the run's snapshot, narrowed to what the agent's live bindings
 * still grant, and the connection tools it dispatches to an MCP server.
 */

/** The name a tool is offered to the model under: its function's. */
export function toolSchemaName(tool: FunctionTool): string {
  return tool.function.name;
}

/**
 * A run snapshot's tools as they are offered now, each once. A snapshot stores no provenance for
 * its tools: an entry under a routine tool's legacy alias is always native (old builds rejected
 * scripts under those names) and is offered under the tool's current name and schema; an entry
 * under a renamed routine tool's current name is kept only when it equals the shipped native
 * schema, so an orphan or colliding script schema never opens or displaces that native tool.
 * Every other native tool frozen under its own name keeps its frozen schema.
 */
export function snapshotOfferedTools(tools: FunctionTool[]): FunctionTool[] {
  const byName = new Map<string, FunctionTool>();
  for (const tool of tools) {
    const frozen = toolSchemaName(tool);
    const name = offeredToolName(frozen);
    const native = REGISTRY[name];
    if (
      native !== undefined &&
      name === frozen &&
      isRenamedRoutineTool(name) &&
      !isDeepStrictEqual(tool, native.schema)
    ) {
      continue;
    }
    if (!byName.has(name)) {
      byName.set(name, native !== undefined && name !== frozen ? native.schema : tool);
    }
  }
  return [...byName.values()];
}

export function snapshotOfferedNames(tools: FunctionTool[]): Set<string> {
  return new Set(snapshotOfferedTools(tools).map(toolSchemaName));
}

/**
 * First-class script schemas follow `script_run`, not the frozen native/MCP list. A script named
 * like a native tool or one of `connectionNames` adds none, and that tool keeps its schema.
 */
export function withFirstClassScriptTools(
  tools: FunctionTool[],
  runScripts: RunScriptSnapshot[],
  scriptRunOffered: boolean,
  connectionNames: readonly string[],
): FunctionTool[] {
  const schemas = firstClassScriptSchemas(runScripts, connectionNames);
  const firstClass = new Set(schemas.map(toolSchemaName));
  const kept = tools.filter((tool) => !firstClass.has(toolSchemaName(tool)));
  if (!scriptRunOffered) {
    return kept;
  }
  return [...kept, ...schemas];
}

/** The organisation, guild, and agent whose bindings decide which tools a generation offers. */
export type ToolBindingScope = {
  orgId?: string | null;
  guildId?: string | null;
  agentId?: string | null;
};

/**
 * What decides a generation's offer beside its bindings: the agent's live settings, whether its
 * run may set schedules, and whether it is a direct run.
 */
export type OfferedToolSettings = {
  browser: boolean;
  /**
   * Whether the agent's config turns the agent-optimized browser on, whatever the System One key:
   * a snapshot that froze `browse` keeps it while this holds, and its calls answer that the key is
   * missing while it is.
   */
  browserOptimized: boolean;
  imageModel: boolean;
  videoModel: boolean;
  scripting: boolean;
  memory: boolean;
  schedules: boolean;
  direct: boolean;
};

/** What decides the offer of a generation of a run of `kind`, beside its bindings, from its agent's live `config`. */
export function offeredToolSettings(config: AgentConfig, kind: RunRow["kind"]): OfferedToolSettings {
  return {
    browser: config.browser,
    browserOptimized: config.browser_optimized === true,
    imageModel: config.image_model !== null,
    videoModel: config.video_model !== null,
    scripting: config.scripting,
    memory: config.memory,
    schedules: kind !== "schedule",
    direct: kind === "direct",
  };
}

/**
 * The snapshot's tool names that the live bindings of `scope`, in `rows`, still grant under
 * `settings`; connection tools and names no native tool owns stay offered. While the browser is
 * on, the step-by-step browser tools a snapshot froze stay offered whatever the browser's mode;
 * `browse` stays offered only while the agent's config keeps the agent-optimized browser on, and
 * `image_generate` and `video_generate` only while it keeps an image model and a video model.
 */
export function liveOfferedNames(
  snapshotNames: Set<string>,
  rows: ResolvableBinding[],
  scope: ToolBindingScope,
  settings: OfferedToolSettings,
): Set<string> {
  const nativeRows = rows.filter((row) => row.catalog_kind === "native_tool");
  if (!nativeRows.length) {
    return snapshotNames;
  }
  const granted = enabledToolNames(resolvedTools(rows, scope));
  const liveNative = new Set([
    ...offeredToolNames(granted, { ...settings, browserOptimized: false }),
    ...offeredToolNames(granted, settings),
  ]);
  const offered = new Set<string>();
  for (const name of snapshotNames) {
    if (name in REGISTRY && !liveNative.has(name)) {
      continue;
    }
    offered.add(name);
  }
  return offered;
}

/** Where a connection tool's calls go: the connection, and the tool's name on its server. */
export type ConnectionTarget = [connectionId: string, remoteName: string];

/**
 * A run snapshot's connection tools, each by the name the model calls it, to where its calls go.
 * A name a native tool answers to is never a connection tool, whatever the snapshot lists:
 * native dispatch wins.
 */
export function mcpIndex(mcp: RunMcpConnection[]): Map<string, ConnectionTarget> {
  const index = new Map<string, ConnectionTarget>();
  for (const group of mcp) {
    for (const tool of group.tools) {
      if (!(offeredToolName(tool.name) in REGISTRY)) {
        index.set(tool.name, [group.connection_id, tool.remote_name]);
      }
    }
  }
  return index;
}
