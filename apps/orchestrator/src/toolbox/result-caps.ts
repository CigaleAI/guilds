/**
 * The byte caps a generation cuts its tool results at: its organisation's, and the cap of each
 * tool that has one of its own, by the name the model calls it.
 */
export type ToolResultCaps = { organisation: number; tools: ReadonlyMap<string, number> };

/** The cap the result of a call of `toolName` is cut at: the tool's own, else the organisation's. */
export function toolResultCap(caps: ToolResultCaps, toolName: string): number {
  return caps.tools.get(toolName) ?? caps.organisation;
}
