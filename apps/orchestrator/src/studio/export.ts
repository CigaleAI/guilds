// A guild as one Markdown document: its text, each agent's Prompt, Memory, routines, and scripts, and
// the notes, tables, and files of its state. Everything is read with the operator's own
// permissions, so the document never holds what the viewer cannot open.

import { loadOperatorActor } from "../artifacts/actors.js";
import { columnCatalog, type CatalogColumn } from "../artifacts/columns.js";
import { listCollectionsWithCounts } from "../artifacts/collections.js";
import { readMemoryVersion } from "../artifacts/memory.js";
import { listStateArtifacts, readStateNotes } from "../artifacts/notes.js";
import type { ArtifactStore } from "../artifacts/store.js";
import type { ArtifactActor } from "../artifacts/types.js";
import { listAgents } from "../db/agents.js";
import { getGuild } from "../db/guilds.js";
import type { Queryable } from "../db/pg.js";
import type { ToolInputSchema } from "../db/schema/index.js";
import type { StudioSessionRow } from "../db/studio.js";
import type { UserRow } from "../db/users.js";
import type { Scripts } from "../scripts/catalog.js";
import type { Schedules } from "../schedules/service.js";
import { StudioNotFoundError } from "./errors.js";
import { assertLive } from "./session.js";

/** What the export reads a guild through. */
export type ExportDeps = { db: Queryable; artifacts: ArtifactStore; scripts: Scripts; schedules: Schedules };

/** A routine as the export prints it: when it wakes its agent, and the instruction it wakes it with. */
export type ExportRoutine = {
  description: string;
  /** The timing in words. */
  label: string;
  cron: string | null;
  paused: boolean;
  instruction: string;
};

/** A script as the export prints it: what it does, the parameters it takes, and its source. */
export type ExportScript = {
  name: string;
  description: string;
  parameters: ToolInputSchema | null;
  source: string;
};

/** An agent as the export prints it: its Prompt, its Memory, its routines, and its scripts. */
export type ExportAgent = {
  name: string;
  focus: string;
  /** The model its runs generate with; null when its config names none. */
  model: string | null;
  prompt: { version: number; content: string };
  memory: { version: number; content: string };
  routines: ExportRoutine[];
  scripts: ExportScript[];
};

/** A note as the export prints it, with its text. */
export type ExportNote = { display_path: string; title: string; version: number; content: string };

/** A table as the export prints it: what it is for, its columns, and how many records it holds. */
export type ExportTable = {
  name: string;
  display_path: string;
  /** The guild that owns it; null for an organisation table. */
  guild: string | null;
  purpose: string;
  records: number;
  columns: CatalogColumn[];
};

/** A file as the export lists it; its bytes stay in the store. */
export type ExportFile = { display_path: string; bytes: number };

/** A guild as the export prints it. */
export type GuildExport = {
  guild: { name: string; about: string; description: string };
  exported_at: string;
  agents: ExportAgent[];
  notes: ExportNote[];
  tables: ExportTable[];
  files: ExportFile[];
};

/** The name the export is saved under. */
export function exportFileName(guildName: string): string {
  return `${guildName} prompts.md`;
}

/**
 * The guild of a live session as `user` reads it: its agents in roster order, then the notes,
 * tables, and files of its state.
 */
export async function loadGuildExport(
  deps: ExportDeps,
  session: StudioSessionRow,
  user: UserRow,
  now: Date,
): Promise<GuildExport> {
  assertLive(session);
  const guildId = session.source_guild_id;
  const guild = await getGuild(deps.db, guildId);
  if (!guild) throw new StudioNotFoundError("guild not found");
  const scope = { orgId: session.org_id, guildId };
  const actor = await loadOperatorActor(deps.db, user, scope);

  const agents: ExportAgent[] = [];
  for (const agent of await listAgents(deps.db, guildId)) {
    const reader = await loadOperatorActor(deps.db, user, { ...scope, agentId: agent.id });
    const routines = await deps.schedules.viewsForAgent(agent.id);
    const scripts = await deps.scripts.listForAgent(agent.id);
    agents.push({
      name: agent.name,
      focus: agent.focus,
      model: agent.config.model,
      prompt: { version: agent.prompt_version, content: agent.prompt },
      memory: await readMemoryVersion(deps.artifacts, reader, agent.id),
      routines: routines.map((routine) => ({
        description: routine.description,
        label: routine.label,
        cron: routine.cron,
        paused: routine.paused,
        instruction: routine.instruction,
      })),
      scripts: scripts.map((script) => ({
        name: script.name,
        description: script.description,
        parameters: script.parameters,
        source: script.source,
      })),
    });
  }

  const notes = await readStateNotes(deps.artifacts, actor, guildId);
  const tables = await stateTables(deps.artifacts, actor, guildId);
  const files = (await listStateArtifacts(deps.artifacts, actor, guildId)).filter((item) => item.kind === "file");
  return {
    guild: { name: guild.name, about: guild.about, description: guild.description },
    exported_at: now.toISOString(),
    agents,
    notes: notes.map(({ href, row }) => ({
      display_path: href,
      title: row.title ?? row.key,
      version: row.version,
      content: row.content_text ?? "",
    })),
    tables,
    files: files.map((file) => ({ display_path: file.display_path, bytes: file.size })),
  };
}

/** The guild's own tables, then the organisation's, each by name. */
async function stateTables(store: ArtifactStore, actor: ArtifactActor, guildId: string): Promise<ExportTable[]> {
  const tables = await listCollectionsWithCounts(store, actor);
  return tables
    .filter((table) => table.scope === "org" || table.guild?.id === guildId)
    .sort((a, b) => Number(!a.guild) - Number(!b.guild) || a.name.localeCompare(b.name))
    .map((table) => ({
      name: table.name,
      display_path: table.display_path,
      guild: table.guild?.name ?? null,
      purpose: table.purpose,
      records: table.count ?? 0,
      columns: columnCatalog(table.columns),
    }));
}

/**
 * `text` in a fenced block that no backtick run inside it closes, so a prompt that is itself
 * Markdown, headings and fences included, stays one block of the document.
 */
function fenced(text: string, language: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${text.replace(/\n+$/, "")}\n${fence}`;
}

/** A Prompt's text as a block, or a line saying it is empty. */
function promptBlock(text: string): string {
  return text.trim() ? fenced(text, "markdown") : "_Empty._";
}

/** One line of text for a heading or a table cell. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function cell(text: string): string {
  return oneLine(text).replace(/\|/g, "\\|");
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function routineSection(routine: ExportRoutine, index: number): string[] {
  const timing = routine.cron ? `${routine.label} (\`${routine.cron}\`)` : routine.label;
  return [
    `##### Routine ${index + 1}: ${oneLine(routine.description) || routine.label}`,
    `- **Wakes:** ${timing}\n- **Status:** ${routine.paused ? "paused" : "active"}`,
    promptBlock(routine.instruction),
  ];
}

function scriptSection(script: ExportScript): string[] {
  return [
    `##### Script: ${script.name}`,
    ...(script.description.trim() ? [script.description.trim()] : []),
    ...(script.parameters ? ["Parameters:", fenced(JSON.stringify(script.parameters, null, 2), "json")] : []),
    fenced(script.source, "python"),
  ];
}

function agentSection(agent: ExportAgent): string[] {
  return [
    `### ${agent.name}`,
    ...(agent.focus.trim() ? [agent.focus.trim()] : []),
    [
      ...(agent.model ? [`- **Model:** ${agent.model}`] : []),
      `- **Routines:** ${agent.routines.length}`,
      `- **Scripts:** ${agent.scripts.length}`,
    ].join("\n"),
    `#### Prompt (version ${agent.prompt.version})`,
    promptBlock(agent.prompt.content),
    `#### Memory (version ${agent.memory.version})`,
    promptBlock(agent.memory.content),
    ...(agent.routines.length ? ["#### Routines", ...agent.routines.flatMap(routineSection)] : []),
    ...(agent.scripts.length ? ["#### Scripts", ...agent.scripts.flatMap(scriptSection)] : []),
  ];
}

function noteSection(note: ExportNote): string[] {
  return [`### ${oneLine(note.title)}`, `\`${note.display_path}\` · version ${note.version}`, promptBlock(note.content)];
}

function columnType(column: CatalogColumn): string {
  return column.values ? `${column.type}: ${column.values.join(", ")}` : column.type;
}

function tableSection(table: ExportTable): string[] {
  const owner = table.guild ? `guild ${table.guild}` : "organisation";
  const rows = table.columns.map(
    (column) =>
      `| ${cell(column.name)} | ${cell(columnType(column))} | ${column.required ? "yes" : ""} | ${column.unique ? "yes" : ""} | ${cell(column.description)} |`,
  );
  return [
    `### ${table.name}`,
    `\`${table.display_path}\` · ${owner} · ${count(table.records, "record")}`,
    ...(table.purpose.trim() ? [table.purpose.trim()] : []),
    ["| Column | Type | Required | Unique | Description |", "|---|---|---|---|---|", ...rows].join("\n"),
  ];
}

/**
 * The guild as one Markdown document: a summary, then each agent with its Prompt, Memory, routines,
 * and scripts, then the notes with their text, the tables with their columns, and the files by
 * path. Every prompt is printed whole in its own fenced block.
 */
export function renderGuildExport(data: GuildExport): string {
  const routines = data.agents.reduce((sum, agent) => sum + agent.routines.length, 0);
  const summary = [
    count(data.agents.length, "agent"),
    count(routines, "routine"),
    count(data.notes.length, "note"),
    count(data.tables.length, "table"),
    count(data.files.length, "file"),
  ].join(", ");
  const blocks = [
    `# ${data.guild.name}`,
    `Exported from Studio on ${data.exported_at}: ${summary}.`,
    ...(data.guild.about.trim() ? [data.guild.about.trim()] : []),
    ...(data.guild.description.trim() ? ["## Description", promptBlock(data.guild.description)] : []),
    "## Agents",
    ...(data.agents.length ? data.agents.flatMap(agentSection) : ["_None._"]),
    "## Notes",
    ...(data.notes.length ? data.notes.flatMap(noteSection) : ["_None._"]),
    "## Tables",
    ...(data.tables.length ? data.tables.flatMap(tableSection) : ["_None._"]),
    "## Files",
    data.files.length
      ? data.files.map((file) => `- \`${file.display_path}\` (${count(file.bytes, "byte")})`).join("\n")
      : "_None._",
  ];
  return `${blocks.join("\n\n")}\n`;
}
