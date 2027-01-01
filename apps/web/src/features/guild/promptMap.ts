import {
  EMBED_PATTERN,
  REFERENCE_PATTERN,
  embedKind,
  embedLabel,
  type EmbedMode,
} from "@guildsrun/ui";
import type { Agent } from "../../api/types/agents";
import type { EmbeddableNote, EmbeddableNoteList, PromptFile } from "../../api/types/notes";
import type { GuildSchedule } from "../../api/types/schedules";
import type { Collection } from "../../api/types/tables";
import { collectionDisplayPath, embedIsBroken } from "../notes/embeds";

export type PromptTarget =
  | { kind: "prompt"; agent: Agent }
  | { kind: "routine"; routine: GuildSchedule }
  | { kind: "note"; path: string; key: string }
  | { kind: "preview"; path: string; resource: "note" | "table" };

export type MapNode = {
  id: string;
  name: string;
  detail: string;
  label: string;
  target: PromptTarget;
  warning: boolean;
  x: number;
  y: number;
};

export type MapEdge = { from: MapNode; to: MapNode; kind: "routine" | EmbedMode };
export type PromptMap = { nodes: MapNode[]; edges: MapEdge[]; width: number; height: number };

type MapInput = {
  agents: readonly Agent[];
  prompts: readonly { data: PromptFile | undefined; error: Error | null }[];
  routines: readonly GuildSchedule[];
  notes: EmbeddableNoteList | undefined;
  collections: readonly Collection[] | undefined;
  orgId: string;
};

const row = 152;
const column = 252;
const margin = 124;

/** The first nonempty Markdown line, with paths shortened to their file names. */
export function firstLine(text: string): string {
  const line = text.split("\n").find((candidate) => candidate.trim()) ?? "";
  return line
    .trim()
    .replace(/^#+\s*/, "")
    .replace(EMBED_PATTERN, (_, path: string) => embedLabel(path))
    .replace(REFERENCE_PATTERN, (_, path: string) => embedLabel(path));
}

type Catalog = {
  notes: Map<string, EmbeddableNote>;
  tables: Map<string, Collection>;
  columns: Map<string, string>;
};

function catalog(input: MapInput): Catalog {
  const notes = new Map(input.notes?.notes.map((note) => [note.display_path, note]));
  const tables = new Map<string, Collection>();
  const columns = new Map<string, string>();
  for (const table of input.collections ?? []) {
    const path = collectionDisplayPath(input.orgId, table);
    tables.set(path, table);
    for (const field of table.columns) columns.set(table.name + "." + field.name, path);
  }
  return { notes, tables, columns };
}

/** A repeated target gets one line. An embed takes precedence over a reference.
 * A known display path in prose and a column inserted as inline code also name a resource. */
function targets(text: string, known: Catalog) {
  const paths = new Map<string, EmbedMode>();
  function collect(
    pattern: RegExp,
    mode: EmbedMode,
    resolve: (value: string) => string | undefined,
  ) {
    for (const match of text.matchAll(pattern)) {
      const path = resolve((match[1] ?? match[0]).trim());
      if (path && embedKind(path) !== "file") paths.set(path, mode);
    }
  }
  collect(/org\/[A-Za-z0-9_-]+\/[^\s[\]()<>"'`]+/g, "reference", (value) => {
    const path = value.replace(/[.,;:!?]+$/, "");
    return known.notes.has(path) || known.tables.has(path) ? path : undefined;
  });
  collect(/`([^`\n]+)`/g, "reference", (value) => known.columns.get(value));
  collect(REFERENCE_PATTERN, "reference", (path) => (path.startsWith("org/") ? path : undefined));
  collect(EMBED_PATTERN, "embed", (path) => path);
  return paths;
}

function promptNode(agent: Agent, prompt: MapInput["prompts"][number] | undefined, y: number): MapNode {
  const detail = prompt?.data ? firstLine(prompt.data.content) || "Empty prompt" : "Loading…";
  return {
    id: `prompt:${agent.id}`,
    name: agent.name,
    detail: prompt?.error ? "Couldn't load this Prompt" : detail,
    warning: Boolean(prompt?.error),
    label: `Edit ${agent.name}'s Prompt`,
    target: { kind: "prompt", agent },
    x: margin,
    y,
  };
}

function routineNode(routine: GuildSchedule, y: number): MapNode {
  const name = firstLine(routine.description) || "Routine";
  return {
    id: `routine:${routine.id}`,
    name,
    detail: routine.paused
      ? "Paused"
      : routine.guild_routines_enabled === false
        ? "On hold"
        : routine.label,
    warning: false,
    label: `Edit ${routine.agent.name}'s routine: ${name}`,
    target: { kind: "routine", routine },
    x: margin + column,
    y,
  };
}

function resourceNode(known: Catalog, path: string, x: number, warning: boolean): MapNode {
  const note = known.notes.get(path);
  const table = known.tables.get(path);
  const kind = embedKind(path) === "table" ? "table" : "note";
  const name = embedLabel(path);
  const detail = table?.purpose || note?.title || (kind === "table" ? "Table" : "Note");
  return {
    id: `resource:${path}`,
    name,
    x,
    y: 0,
    warning,
    detail: warning ? "Unavailable" : detail,
    label: `${note ? "Edit" : "Preview"} ${kind} ${name}`,
    target: note
      ? { kind: "note", path, key: note.key }
      : { kind: "preview", path, resource: kind },
  };
}

type Source = { node: MapNode; links: Map<string, EmbedMode> };

/** Walk outwards from all prompts together. A shared path has one icon at its nearest hop,
 * even when a note links back to a note we already visited. */
function resources(input: MapInput, known: Catalog, sources: Source[], edges: MapEdge[]) {
  const start = margin + (edges.length ? 2 : 1) * column;
  const byPath = new Map<string, MapNode>();
  const layers: MapNode[][] = [];
  function makeNode(path: string, depth: number) {
    const warning =
      !known.notes.has(path) &&
      !known.tables.has(path) &&
      embedIsBroken(path, { ...input, serverBroken: [] });
    return resourceNode(known, path, start + column * depth, warning);
  }
  const queue = sources.map((source) => ({ ...source, depth: 0 }));
  for (const { node, links, depth } of queue) {
    for (const [path, kind] of links) {
      const to = byPath.get(path) ?? makeNode(path, depth);
      edges.push({ from: node, to, kind });
      if (byPath.has(path)) continue;
      byPath.set(path, to);
      (layers[depth] ??= []).push(to);
      const body = known.notes.get(path)?.content;
      if (body) queue.push({ node: to, links: targets(body, known), depth: depth + 1 });
    }
  }
  return layers;
}

/** Order each column by its incoming links, keeping single links horizontal where space allows. */
function placeLayer(layer: MapNode[], edges: MapEdge[], height: number) {
  const parents = new Map<MapNode, number[]>();
  for (const { from, to } of edges) {
    if (to.x !== layer[0]?.x || from.x >= to.x) continue;
    const rows = parents.get(to) ?? [];
    rows.push(from.y);
    parents.set(to, rows);
  }
  for (const node of layer) {
    const rows = parents.get(node) ?? [];
    node.y = rows.reduce((sum, y) => sum + y, 0) / rows.length;
  }
  layer.sort((a, b) => a.y - b.y);
  let min = 56;
  layer.forEach((node, i) => {
    const max = height - (layer.length - i) * row + 56;
    node.y = Math.max(min, Math.min(max, node.y));
    min = node.y + row;
  });
}

/** A guild with no links yet uses a grid of agent icons. */
function agentGrid(nodes: MapNode[]): PromptMap {
  const columns = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(nodes.length))));
  nodes.forEach((node, index) => {
    node.x = margin + (index % columns) * column;
    node.y = 56 + Math.floor(index / columns) * row;
  });
  return {
    nodes,
    edges: [],
    width: 2 * margin + (columns - 1) * column,
    height: Math.ceil(nodes.length / columns) * row + 12,
  };
}

/** Keep each agent beside its routines, leaving a clear lane for direct links to resources. */
export function promptMap(input: MapInput): PromptMap {
  const known = catalog(input);
  const sources: Source[] = [];
  const edges: MapEdge[] = [];
  let top = 0;
  input.agents.forEach((agent, index) => {
    const prompt = input.prompts[index];
    const text = prompt?.data?.content ?? "";
    const routines = input.routines
      .filter((r) => r.agent_id === agent.id)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    const links = targets(text, known);
    const linked = links.size > 0;
    const lane = linked && routines.length % 2 ? row / 2 : 0;
    const middle = (Math.max(0, routines.length - 1) * row) / 2;
    const node = promptNode(agent, prompt, top + middle + (linked && routines.length > 1 ? 21 : 0));
    sources.push({ node, links });
    routines.forEach((routine, i) => {
      const to = routineNode(routine, top + lane + i * row);
      sources.push({ node: to, links: targets(routine.instruction, known) });
      edges.push({ from: node, to, kind: "routine" });
    });
    top += Math.max(1, routines.length) * row + lane;
  });
  const layers = resources(input, known, sources, edges);
  const nodes = sources.map(({ node }) => node);
  if (!edges.length) return agentGrid(nodes);
  const height = Math.max(top, ...layers.map((layer) => layer.length * row));
  for (const node of nodes) node.y += (height - top) / 2 + 56;
  for (const layer of layers) {
    placeLayer(layer, edges, height);
    nodes.push(...layer);
  }
  const width = Math.max(...nodes.map((node) => node.x)) + margin;
  return { nodes, edges, width, height: height + 12 };
}

/** Lines meet the sides of the icons. Same-layer and returning links bend around the labels. */
export function edgePath({ from, to }: MapEdge): string {
  const { x, y } = from;
  const dx = to.x - x;
  const end = to.x - 35;
  if (dx === 0) {
    const bend = from === to ? 64 : 0;
    return `M${x + 34} ${y - 6} C${x + 142} ${y - 6 - bend} ${x + 142} ${to.y + 6 + bend} ${x + 34} ${to.y + 6}`;
  }
  if (dx < 0) {
    const mid = y - 51;
    return `M${x - 34} ${y} Q${x - 106} ${y} ${x - 106} ${mid} H${to.x + 110} Q${to.x + 90} ${to.y} ${to.x + 34} ${to.y}`;
  }
  const turn = to.x - column / 2;
  return `M${x + 36} ${y} H${to.x - column + 38} C${turn + 25} ${y} ${turn - 25} ${to.y} ${end} ${to.y}`;
}
