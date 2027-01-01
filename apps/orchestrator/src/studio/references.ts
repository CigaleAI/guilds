import type { ArtifactActor } from "../artifacts/types.js";
import type { ArtifactRow } from "../db/artifacts.js";
import type { ArtifactStore, CollectionView } from "../artifacts/store.js";
import { promptDisplayPath, promptEmbedRun, type PromptEmbedRun } from "../artifacts/prompt.js";
import { listAgents, type AgentRow } from "../db/agents.js";
import type { Queryable } from "../db/pg.js";
import { listGuildCollections } from "../artifacts/guild-tables.js";
import { readStateNotes } from "../artifacts/notes.js";
import {
  collectPromptEmbeds,
  embedGraph,
  type EmbedGraph,
  withoutEmbeds,
} from "../artifacts/embeds.js";

export type ReferenceNodeKind = "prompt" | "note" | "table" | "unresolved";

/** A Prompt, a note or table, or a link target that does not resolve. */
export type ReferenceNode = {
  /** The display path, or the link as written when it does not resolve. */
  id: string;
  kind: ReferenceNodeKind;
  label: string;
  /** The agent whose Prompt it is; null for a note, a table, and a link that does not resolve. */
  agent_id: string | null;
  collection_id: string | null;
  /** Part of the guild's state, rather than only reached from it. */
  in_state: boolean;
  /** UTF-8 size of its text. */
  bytes: number;
  /** For a Prompt: the note text a run inlines, counted against the embed budget. */
  inlined_bytes: number | null;
  /** The hop at which each agent's run meets it: 0 its own Prompt, 1 and 2 inlined, 3 left as text. */
  hops: Record<string, number>;
  /** Embed hops from the nearest Prompt; null when no Prompt reaches it. */
  depth: number | null;
  /** Why a link does not resolve. */
  reason: string | null;
  /** The agents whose runs meet it at an inlined level but cannot read it, so they get the unreachable marker. */
  unreachable_for: string[];
};

/**
 * `inlined`: the holder's embeds are expanded in some run. `too_deep`: runs meet the holder only at
 * the last inlined level, so the embed stays text. `unreached`: no Prompt reaches the holder.
 * `broken`: the target does not resolve, or a run that inlines the holder cannot read it. `named`: the text names the path without embedding it.
 */
export type ReferenceEdgeStatus = "inlined" | "too_deep" | "unreached" | "broken" | "named";

export type ReferenceEdge = {
  from: string;
  to: string;
  kind: "embed" | "name";
  status: ReferenceEdgeStatus;
};

export type GuildReferences = {
  guild_id: string;
  budget: number;
  depth: number;
  nodes: ReferenceNode[];
  edges: ReferenceEdge[];
};

export type ReferencePrompt = { agent_id: string; label: string; display_path: string; text: string };

/** A note or table; `text` is null for a table, and for a note too far from any Prompt to be read. */
export type ReferenceFile = {
  display_path: string;
  kind: "note" | "table";
  label: string;
  collection_id: string | null;
  in_state: boolean;
  text: string | null;
};

export type UnresolvedLink = { href: string; reason: string };

export type ReferenceInput = {
  guild_id: string;
  prompts: ReferencePrompt[];
  files: ReferenceFile[];
  unresolved: UnresolvedLink[];
  /** Each agent's run of its Prompt as that agent reads, by agent id. */
  runs: Map<string, PromptEmbedRun>;
  /** How many embed levels a run inlines. */
  depth: number;
  /** The bytes of note text a run inlines at most. */
  budget: number;
};

type EdgeContext = {
  hops: Map<string, Record<string, number>>;
  unresolved: Set<string>;
  /** The agents that cannot read each target, by display path. */
  blocked: Map<string, string[]>;
  /** How many embed levels a run inlines. */
  depth: number;
};

// A display path as prose names it: `org/<org_id>/…` up to a space, quote, or bracket.
const NAMED_PATH = /org\/[A-Za-z0-9_]+\/[^\s[\]()<>"'`]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

const byteSize = (text: string | null): number => Buffer.byteLength(text ?? "", "utf8");

/** What each Prompt and file embeds or names, how deep each run meets it, and what does not resolve. */
export function buildReferences(input: ReferenceInput): GuildReferences {
  const hops = hopsByTarget(input);
  const blocked = blockedAgents(input.runs);
  const texts = noteTexts(input.files);
  const nodes = new Map<string, ReferenceNode>();
  for (const item of input.unresolved) nodes.set(item.href, unresolvedNode(item, hops));
  for (const file of input.files) nodes.set(file.display_path, fileNode(file, hops));
  for (const prompt of input.prompts) nodes.set(prompt.display_path, promptNode(prompt, input.runs.get(prompt.agent_id), texts));
  for (const node of nodes.values()) node.unreachable_for = blocked.get(node.id) ?? [];
  const edges = referenceEdges(input, [...nodes.values()], {
    hops,
    unresolved: new Set(input.unresolved.map((item) => item.href)),
    blocked,
    depth: input.depth,
  });
  return {
    guild_id: input.guild_id,
    budget: input.budget,
    depth: input.depth,
    nodes: withDepths([...nodes.values()], edges),
    edges,
  };
}

/** Each live note's text, by display path, for the notes that were read. */
export function noteTexts(files: readonly ReferenceFile[]): Map<string, string> {
  return new Map(
    files.flatMap((file) =>
      file.kind === "note" && file.text !== null ? [[file.display_path, file.text]] : [],
    ),
  );
}

function hopsByTarget(input: ReferenceInput): Map<string, Record<string, number>> {
  const hops = new Map<string, Record<string, number>>();
  const meet = (id: string, agentId: string, hop: number) => {
    const met = hops.get(id) ?? {};
    met[agentId] = Math.min(met[agentId] ?? hop, hop);
    hops.set(id, met);
  };
  for (const prompt of input.prompts) meet(prompt.display_path, prompt.agent_id, 0);
  for (const [agentId, run] of input.runs) {
    for (const step of run.steps) meet(step.href, agentId, step.depth);
  }
  return hops;
}

/** The agents that cannot read each embed target their runs inline, by target. */
function blockedAgents(runs: Map<string, PromptEmbedRun>): Map<string, string[]> {
  const blocked = new Map<string, string[]>();
  for (const [agentId, run] of runs) {
    for (const href of run.unreachable) blocked.set(href, [...(blocked.get(href) ?? []), agentId]);
  }
  return blocked;
}

function promptNode(prompt: ReferencePrompt, run: PromptEmbedRun | undefined, texts: Map<string, string>): ReferenceNode {
  const unreachable = run?.unreachable ?? new Set<string>();
  const inlined = (run?.steps ?? []).filter((step) => step.inlined && !unreachable.has(step.href));
  return {
    id: prompt.display_path,
    kind: "prompt",
    label: prompt.label,
    agent_id: prompt.agent_id,
    collection_id: null,
    in_state: true,
    bytes: byteSize(prompt.text),
    inlined_bytes: inlined.reduce((sum, step) => sum + byteSize(texts.get(step.href) ?? null), 0),
    hops: { [prompt.agent_id]: 0 },
    depth: 0,
    reason: null,
    unreachable_for: [],
  };
}

function fileNode(file: ReferenceFile, hops: Map<string, Record<string, number>>): ReferenceNode {
  return {
    id: file.display_path,
    kind: file.kind,
    label: file.label,
    agent_id: null,
    collection_id: file.collection_id,
    in_state: file.in_state,
    bytes: byteSize(file.text),
    inlined_bytes: null,
    hops: hops.get(file.display_path) ?? {},
    depth: null,
    reason: null,
    unreachable_for: [],
  };
}

function unresolvedNode(
  link: UnresolvedLink,
  hops: Map<string, Record<string, number>>,
): ReferenceNode {
  return {
    id: link.href,
    kind: "unresolved",
    label: link.href,
    agent_id: null,
    collection_id: null,
    in_state: false,
    bytes: 0,
    inlined_bytes: null,
    hops: hops.get(link.href) ?? {},
    depth: null,
    reason: link.reason,
    unreachable_for: [],
  };
}

function referenceEdges(
  input: ReferenceInput,
  nodes: ReferenceNode[],
  context: EdgeContext,
): ReferenceEdge[] {
  const sources = [
    ...input.prompts.map((prompt) => ({ id: prompt.display_path, text: prompt.text })),
    ...input.files.flatMap((file) =>
      file.text === null ? [] : [{ id: file.display_path, text: file.text }],
    ),
  ];
  const named = new Set(nodes.filter((node) => node.kind !== "unresolved").map((node) => node.id));
  return sources.flatMap((source) => {
    const embeds = collectPromptEmbeds(source.text);
    const names = namedPaths(source.text, named).filter(
      (path) => path !== source.id && !embeds.includes(path),
    );
    return [
      ...embeds.map((to) => embedEdge(context, source.id, to)),
      ...names.map((to): ReferenceEdge => ({ from: source.id, to, kind: "name", status: "named" })),
    ];
  });
}

function embedEdge(context: EdgeContext, from: string, to: string): ReferenceEdge {
  return { from, to, kind: "embed", status: embedStatus(context, from, to) };
}

function embedStatus(context: EdgeContext, from: string, to: string): ReferenceEdgeStatus {
  if (context.unresolved.has(to) || isBlockedEmbed(context, from, to)) return "broken";
  const hops = Object.values(context.hops.get(from) ?? {});
  if (hops.some((hop) => hop < context.depth)) return "inlined";
  return hops.length ? "too_deep" : "unreached";
}

/** Whether a run that expands the holder's embeds cannot read the target. */
function isBlockedEmbed(context: EdgeContext, from: string, to: string): boolean {
  const blocked = context.blocked.get(to) ?? [];
  return Object.entries(context.hops.get(from) ?? {}).some(
    ([agentId, hop]) => hop < context.depth && blocked.includes(agentId),
  );
}

/** The known display paths a text names outside its embeds, each once. */
export function namedPaths(text: string, known: ReadonlySet<string>): string[] {
  const found = new Set<string>();
  for (const match of withoutEmbeds(text).matchAll(NAMED_PATH)) {
    const path = match[0].replace(TRAILING_PUNCTUATION, "");
    if (known.has(path)) found.add(path);
  }
  return [...found];
}

/** Each node's depth: its nearest run's hop, then one more per embed past the walked levels. */
function withDepths(nodes: ReferenceNode[], edges: ReferenceEdge[]): ReferenceNode[] {
  const depth = new Map<string, number>();
  for (const node of nodes) {
    const hops = Object.values(node.hops);
    if (hops.length) depth.set(node.id, Math.min(...hops));
  }
  const embeds = edges.filter((edge) => edge.kind === "embed");
  let frontier = new Set(depth.keys());
  while (frontier.size) frontier = deepen(depth, frontier, embeds);
  return nodes.map((node) => ({ ...node, depth: depth.get(node.id) ?? null }));
}

function deepen(
  depth: Map<string, number>,
  frontier: Set<string>,
  embeds: ReferenceEdge[],
): Set<string> {
  const next = new Set<string>();
  for (const edge of embeds.filter((item) => frontier.has(item.from) && !depth.has(item.to))) {
    depth.set(edge.to, (depth.get(edge.from) ?? 0) + 1);
    next.add(edge.to);
  }
  return next;
}

// ---------------------------------------------------------------------------
// Loading: the guild's files as the operator may read them, each Prompt's run as its agent reads.

export type ReferenceDeps = { db: Queryable; artifacts: ArtifactStore };

/**
 * What every Prompt and file in a guild's state embeds or names, read as `actor`: the notes whose
 * access list names the guild, one of its agents, or the organisation, the guild's and the
 * organisation's tables, and what their embeds reach.
 * Each Prompt's run is walked as its agent, so an embed the agent cannot read shows as broken.
 */
export async function loadGuildReferences(
  deps: ReferenceDeps,
  actor: ArtifactActor,
  guildId: string,
): Promise<GuildReferences> {
  const agents = await listAgents(deps.db, guildId);
  const prompts = agents.map((agent) => referencePrompt(actor.orgId, agent));
  const state = await loadStateFiles(deps.artifacts, actor, guildId);
  const graph = await embedGraph(
    deps.artifacts,
    actor,
    [...prompts.map((prompt) => prompt.text), ...state.flatMap((file) => (file.text === null ? [] : [file.text]))],
    new Set(state.map((file) => file.display_path)),
  );
  const runs = new Map<string, PromptEmbedRun>();
  for (const agent of agents) {
    runs.set(agent.id, await promptEmbedRun(deps.artifacts, agent));
  }
  return buildReferences({
    guild_id: guildId,
    prompts,
    files: [...state, ...graph.targets.map(reachedFile)],
    unresolved: graph.unresolved,
    runs,
    depth: graph.depth,
    budget: graph.budget,
  });
}

/** A note or table the guild's state reaches outside it: a note's text only where the walk read it. */
function reachedFile(target: EmbedGraph["targets"][number]): ReferenceFile {
  if (target.kind === "note") {
    return { ...noteFile(target.href, target.row), text: target.text };
  }
  const scope = target.collection.guild_id ? "guild" : "org";
  return tableFile({ id: target.collection.id, name: target.collection.name, display_path: target.href, scope }, false);
}

function referencePrompt(orgId: string, agent: Pick<AgentRow, "id" | "name" | "prompt">): ReferencePrompt {
  const agentId = agent.id;
  return {
    agent_id: agentId,
    label: agent.name,
    display_path: promptDisplayPath(orgId, agentId),
    text: agent.prompt,
  };
}

async function loadStateFiles(
  store: ArtifactStore,
  actor: ArtifactActor,
  guildId: string,
): Promise<ReferenceFile[]> {
  const notes = await readStateNotes(store, actor, guildId);
  const tables = await listGuildCollections(store, actor, guildId);
  return [
    ...notes.map((note) => ({ ...noteFile(note.href, note.row), in_state: true })),
    ...tables.map((table) => tableFile(table, true)),
  ];
}

function noteFile(displayPath: string, row: ArtifactRow): ReferenceFile {
  return {
    display_path: displayPath,
    kind: "note",
    label: row.title || row.key.replace(/\.md$/, ""),
    collection_id: null,
    in_state: false,
    text: row.content_text ?? "",
  };
}

function tableFile(
  table: Pick<CollectionView, "id" | "name" | "display_path" | "scope">,
  inState: boolean,
): ReferenceFile {
  return {
    display_path: table.display_path,
    kind: "table",
    label: table.name,
    collection_id: table.id,
    in_state: inState,
    text: null,
  };
}
