import type { RunScriptSnapshot } from "../db/schema/index.js";
import type { AgentScript } from "./catalog.js";
import { isNativeOrConnectionToolName } from "./validation.js";

export const RUN_SCRIPT_SNAPSHOT_FIELDS = [
  "id",
  "name",
  "description",
  "parameters",
  "source",
  "source_hash",
] as const;

export function toRunScriptSnapshot(script: AgentScript): RunScriptSnapshot {
  return {
    id: script.id,
    name: script.name,
    description: script.description,
    parameters: script.parameters,
    source: script.source,
    source_hash: script.source_hash,
  };
}

export function snapshotAgentScripts(scripts: AgentScript[]): RunScriptSnapshot[] {
  return scripts.map(toRunScriptSnapshot);
}

/**
 * The scripts of a run's snapshot that are tools of their own: those with parameters, except one
 * named like a native tool or like one of the run's connection tools, which `script_run` alone runs.
 */
export function firstClassSnapshots(
  snapshot: RunScriptSnapshot[],
  connectionNames: readonly string[] = [],
): RunScriptSnapshot[] {
  return snapshot.filter(
    (row) => row.parameters !== null && !isNativeOrConnectionToolName(row.name, connectionNames),
  );
}

export function snapshotNameSet(snapshot: RunScriptSnapshot[]): Set<string> {
  return new Set(snapshot.map((row) => row.name));
}

export function liveExtraRows(snapshot: RunScriptSnapshot[], live: AgentScript[]): AgentScript[] {
  const pinned = snapshotNameSet(snapshot);
  return live.filter((script) => !pinned.has(script.name));
}
