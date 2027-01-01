import { TOOL_RESULT_MAX_BYTES_CEILING } from "../db/schema/index.js";
import { OBJECTIVE_TOOLS } from "../seed/catalog.js";

/**
 * The byte caps a generation cuts its tool results at: its organisation's, and the cap of each
 * tool that has one of its own, by the name the model calls it.
 */
export type ToolResultCaps = { organisation: number; tools: ReadonlyMap<string, number> };

/** Whether `toolName` is an objective tool, whose results are cut at the highest cap a result can have. */
export function hasFixedResultCap(toolName: string): boolean {
  return OBJECTIVE_TOOLS.some((name) => name === toolName);
}

/**
 * The cap the result of a call of `toolName` is cut at: the highest a result can have for an
 * objective tool, so an objective is always read whole; else the tool's own, else the organisation's.
 */
export function toolResultCap(caps: ToolResultCaps, toolName: string): number {
  if (hasFixedResultCap(toolName)) {
    return TOOL_RESULT_MAX_BYTES_CEILING;
  }
  return caps.tools.get(toolName) ?? caps.organisation;
}
