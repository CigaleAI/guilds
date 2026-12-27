import { CONNECTORS } from "../connectors/index.js";

export const SHARED_HOST_ID = "host_shared";

export const NOTE_TOOLS = ["note_find", "note_get", "note_write", "note_delete"] as const;

export const RECORD_TOOLS = [
  "record_search",
  "record_list",
  "record_add",
  "record_update",
  "record_remove",
] as const;

export const FILE_TOOLS = ["file_find", "file_fetch", "file_put", "file_delete"] as const;

export const ARTIFACT_TOOLS = [...NOTE_TOOLS, ...RECORD_TOOLS, ...FILE_TOOLS, "memory_write"] as const;

export const SCRIPT_TOOLS = [
  "script_create",
  "script_list",
  "script_read",
  "script_run",
  "script_delete",
] as const;

export const SCHEDULE_TOOLS = [
  "routines_create_cron",
  "routines_create_window",
  "routines_list",
  "routines_update",
  "routines_pause",
  "routines_resume",
  "routines_delete",
] as const;

/**
 * The names the routine tools are also called by and never offered under, each to the tool it
 * names. A binding of a routine tool is stored under its name here, whichever name it is set by.
 */
export const ROUTINE_TOOL_ALIASES: ReadonlyMap<string, (typeof SCHEDULE_TOOLS)[number]> = new Map([
  ["schedule_create_cron", "routines_create_cron"],
  ["schedule_create_window", "routines_create_window"],
  ["schedule_list", "routines_list"],
  ["schedule_update", "routines_update"],
  ["schedule_pause", "routines_pause"],
  ["schedule_resume", "routines_resume"],
  ["schedule_delete", "routines_delete"],
]);

const RENAMED_ROUTINE_TOOLS: ReadonlySet<string> = new Set(ROUTINE_TOOL_ALIASES.values());

/** Whether `name` is the current name of a routine tool that also has a legacy alias. */
export function isRenamedRoutineTool(name: string): boolean {
  return RENAMED_ROUTINE_TOOLS.has(name);
}

/** The name the tool called `name` is offered under: `name` itself unless it is a routine tool's alias. */
export function offeredToolName(name: string): string {
  return ROUTINE_TOOL_ALIASES.get(name) ?? name;
}

/** Every name the tool called `name` answers to, the one it is offered under first. */
export function toolSpellings(name: string): string[] {
  const offered = offeredToolName(name);
  const aliases = [...ROUTINE_TOOL_ALIASES].filter(([, tool]) => tool === offered).map(([alias]) => alias);
  return [offered, ...aliases];
}

/**
 * The catalog id a binding of the native tool called `name` is stored under.
 * Stored bindings keep the `schedule_*` catalog ids so no migration is needed.
 */
export function storedToolId(name: string): string {
  const offered = offeredToolName(name);
  for (const [alias, tool] of ROUTINE_TOOL_ALIASES) {
    if (tool === offered) {
      return alias;
    }
  }
  return name;
}

export const WAKE_TOOLS = ["wake_after", "wake_cancel"] as const;

// secret_request is offered on direct runs only; the operator answers it in that chat.
export const SECRET_TOOLS = ["secret_store", "secret_request"] as const;

export const NATIVE_TOOLS = [
  ...ARTIFACT_TOOLS,
  ...SCRIPT_TOOLS,
  ...SCHEDULE_TOOLS,
  ...SECRET_TOOLS,
  "group_post",
  ...WAKE_TOOLS,
] as const;

export const DROPPED_NATIVE_TOOLS = [
  "artifact_find",
  "artifact_get",
  "artifact_delete",
  "note_read",
  "note_list",
  "collection_create",
  "collection_delete",
  "object_find",
  "object_get",
  "object_put",
  "object_delete",
  "schedule_create",
  "code_task",
  "shell",
  "shell_status",
  "file_read",
  "code_search",
] as const;

// Connectors that no longer exist. Seed deletes the row, which cascades
// its connections, listed tools, and connection bindings, plus the server
// and tool overlays that name it.
export const DROPPED_MCP_SERVERS: ReadonlyArray<{ id: string; slug: string; tools: readonly string[] }> = [];

export const PLATFORM_NATIVE_TOOLS = [
  ...NOTE_TOOLS,
  ...RECORD_TOOLS,
  ...FILE_TOOLS,
  ...SCRIPT_TOOLS,
  ...SCHEDULE_TOOLS,
  "memory_write",
  ...SECRET_TOOLS,
  "group_post",
  ...WAKE_TOOLS,
] as const;

/** Core's connectors as the seed installs them. */
export const MCP_SEED_SERVERS = CONNECTORS.entries().map((entry) => ({ id: entry.id, slug: entry.manifest.slug }));
