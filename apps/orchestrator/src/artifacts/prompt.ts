import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type pg from "pg";
import {
  collectPromptEmbeds,
  EMBED_DEPTH,
  embedSource,
  embedSourceShownTo,
  inlinePromptEmbeds,
  inspectEmbed,
  inspectPromptEmbeds,
  noteReader,
  snapshotPromptCollections,
  snapshotPromptEmbeds,
  promptEmbedActor,
  walkPromptEmbeds,
  type EmbedSource,
  type EmbedStep,
} from "./embeds.js";
import { ArtifactError } from "./errors.js";
import { getMemoryRow, storedMemoryText } from "./memory.js";
import { displayPathFor } from "./paths.js";
import type { ArtifactStore } from "./store.js";
import { PROMPT_REVISIONS_MAX, WRITE_MAX_BYTES, type ArtifactActor } from "./types.js";
import {
  getAgentPrompt,
  insertPromptRevision,
  lockAgentPrompt,
  prunePromptRevisions,
  updateAgentPrompt,
  type AgentRow,
  type AgentPromptRow,
} from "../db/agents.js";
import type { HashedArtifactRow } from "../db/artifacts.js";
import { recordFileChange } from "../db/file-changes.js";
import { type Queryable, withTransaction } from "../db/pg.js";
import type { RunPromptSource } from "../db/schema/index.js";

const FALLBACK_PROMPT = "Assist the user and collaborate with the guild members.\n";

/**
 * A new agent's Prompt: its focus, else the `prompt.md` template under `templatesRoot`, else a
 * one-line default when there is no templates root or it holds no `prompt.md`.
 */
export function resolvePromptContent(seed: string, templatesRoot = ""): string {
  const focus = seed.trim();
  if (focus) {
    return `${focus}\n`;
  }
  return (templatesRoot ? readPromptTemplate(templatesRoot) : null) ?? FALLBACK_PROMPT;
}

/** The `prompt.md` template under `templatesRoot`; null when the file does not exist, and any other read failure thrown. */
function readPromptTemplate(templatesRoot: string): string | null {
  try {
    return readFileSync(path.join(templatesRoot, "prompt.md"), "utf8");
  } catch (error) {
    if (isMissingFile(error)) {
      return null;
    }
    throw error;
  }
}

function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function hashPromptContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function promptDisplayPath(orgId: string, agentId: string): string {
  return displayPathFor({
    orgId,
    agentId,
    kind: "prompt",
    path: "",
    key: "prompt.md",
  });
}

/** A new text for an agent's Prompt, and the version it replaces when the writer names one. */
export type PromptWrite = { content: string; expectedVersion?: number | undefined };

export async function writeAgentPrompt(
  pool: Queryable,
  actor: ArtifactActor,
  agentId: string,
  write: PromptWrite,
): Promise<AgentPromptRow> {
  return withTransaction(pool, (client) => writeAgentPromptInTransaction(client, actor, agentId, write));
}

/**
 * Writes the agent's Prompt inside the transaction `tx` runs. The text it replaces is kept as a
 * revision; a write that changes nothing returns the Prompt as it is.
 */
async function writeAgentPromptInTransaction(
  tx: pg.PoolClient,
  actor: ArtifactActor,
  agentId: string,
  write: PromptWrite,
): Promise<AgentPromptRow> {
  const { content, expectedVersion } = write;
  if (!actor.operator) {
    throw new ArtifactError("prompt is not writable", 422);
  }
  if (Buffer.byteLength(content, "utf8") > WRITE_MAX_BYTES) {
    throw new ArtifactError("write exceeds 256 KB", 422);
  }
  const locked = await lockAgentPrompt(tx, actor.orgId, agentId);
  if (!locked) {
    throw new ArtifactError("prompt.md not found", 404);
  }
  if (expectedVersion !== undefined && locked.version !== expectedVersion) {
    throw new ArtifactError("version conflict", 409);
  }
  const hash = hashPromptContent(content);
  if (locked.content_hash === hash) {
    return locked;
  }
  const now = new Date();
  if (locked.content_text) {
    await insertPromptRevision(tx, locked, actor, now);
    await prunePromptRevisions(tx, locked.org_id, agentId, PROMPT_REVISIONS_MAX);
  }
  const prompt = await updateAgentPrompt(tx, locked, { text: content, hash }, now);
  if (!prompt) {
    throw new ArtifactError("version conflict", 409);
  }
  await recordFileChange(tx, actor, {
    orgId: prompt.org_id,
    promptAgentId: prompt.agent_id,
    displayPath: promptDisplayPath(prompt.org_id, prompt.agent_id),
    operation: "update",
    version: prompt.version,
  });
  return prompt;
}

/** A draft of an agent's Prompt: the text it proposes and the version of the Prompt it was built on. */
export type PromptDraft = { content: string; baseVersion: number };

/**
 * What publishing a draft did: nothing when the agent has no Prompt, when its Prompt is no longer at
 * the draft's version, or when the draft's text is the Prompt's; otherwise the Prompt as written.
 */
export type PromptPublish =
  | { outcome: "missing" }
  | { outcome: "conflict" }
  | { outcome: "unchanged" }
  | { outcome: "published"; prompt: AgentPromptRow };

/**
 * Writes a draft as the agent's Prompt inside the transaction `tx` runs, when the Prompt is still at
 * the draft's version and the draft changes its text. A version that moves on during the write is
 * a conflict too.
 */
export async function publishAgentPrompt(
  tx: pg.PoolClient,
  actor: ArtifactActor,
  agentId: string,
  draft: PromptDraft,
): Promise<PromptPublish> {
  const live = await getAgentPrompt(tx, actor.orgId, agentId);
  if (!live) {
    return { outcome: "missing" };
  }
  if (live.version !== draft.baseVersion) {
    return { outcome: "conflict" };
  }
  if (hashPromptContent(draft.content) === live.content_hash) {
    return { outcome: "unchanged" };
  }
  try {
    const prompt = await writeAgentPromptInTransaction(tx, actor, agentId, {
      content: draft.content,
      expectedVersion: draft.baseVersion,
    });
    return { outcome: "published", prompt };
  } catch (error) {
    if (error instanceof ArtifactError && error.status === 409) {
      return { outcome: "conflict" };
    }
    throw error;
  }
}

/** A Prompt's text with its embeds inlined, or why the store refuses to inline them. */
export type PromptExpansion = { ok: true; text: string } | { ok: false; error: string };

/** An agent's Prompt as its next run reads it, and the Memory the run reads beside it. */
export type AgentPromptView = {
  /** The Prompt as the operator wrote it. */
  text: string;
  version: number;
  /** The hash of `text`. */
  hash: string;
  displayPath: string;
  /** Whether `text` embeds a note or a table. */
  hasEmbeds: boolean;
  /** `text` with its embeds inlined as the agent reads them. */
  expanded: PromptExpansion;
  /** The agent's Memory as stored; null when it has none. */
  memory: HashedArtifactRow | null;
  /** The Memory text a prompt reads. */
  memoryText: string;
};

/** `text` as the agent's run would read it as its Prompt: its embeds inlined as the agent reads them. ArtifactError past the embed budget. */
export async function expandPromptText(store: ArtifactStore, agent: AgentRow, text: string): Promise<string> {
  return inlinePromptEmbeds(embedSource(store), promptEmbedActor(agent.org_id, agent), text);
}

/** A Prompt's text with its embeds inlined as `actor` reads them, or the message of the ArtifactError that refuses inlining them. */
export async function expandPromptEmbeds(source: EmbedSource, actor: ArtifactActor, prompt: string): Promise<PromptExpansion> {
  try {
    return { ok: true, text: await inlinePromptEmbeds(source, actor, prompt) };
  } catch (error) {
    if (error instanceof ArtifactError) {
      return { ok: false, error: error.message };
    }
    throw error;
  }
}

/** The agent's Prompt, inlined as its next run reads it, with the agent's Memory. */
export async function agentPrompt(store: ArtifactStore, agent: AgentRow): Promise<AgentPromptView> {
  return readAgentPrompt(store, embedSource(store), agent);
}

/**
 * The agent's Prompt as the operator `viewer` is shown it: inlined as its next run reads it, but with
 * the unreachable marker in place of each note, file, or table hidden from the viewer; with the
 * agent's Memory.
 */
export async function agentPromptShownTo(store: ArtifactStore, viewer: ArtifactActor, agent: AgentRow): Promise<AgentPromptView> {
  return readAgentPrompt(store, embedSourceShownTo(store, viewer), agent);
}

/** The agent's Prompt with its embeds inlined from `source` as the agent reads them, with the agent's Memory. */
async function readAgentPrompt(store: ArtifactStore, source: EmbedSource, agent: AgentRow): Promise<AgentPromptView> {
  const expanded = await expandPromptEmbeds(source, promptEmbedActor(agent.org_id, agent), agent.prompt);
  const memory = await getMemoryRow(store, promptEmbedActor(agent.org_id, agent), agent.id);
  return {
    text: agent.prompt,
    version: agent.prompt_version,
    hash: agent.prompt_hash,
    displayPath: promptDisplayPath(agent.org_id, agent.id),
    hasEmbeds: collectPromptEmbeds(agent.prompt).length > 0,
    expanded,
    memory,
    memoryText: storedMemoryText(memory),
  };
}

/**
 * Where a run's Prompt comes from: its version, hash and display path, and the notes and
 * collections it embeds as the agent reads them.
 */
export async function promptSnapshot(store: ArtifactStore, agent: AgentRow): Promise<RunPromptSource> {
  const source = embedSource(store);
  const actor = promptEmbedActor(agent.org_id, agent);
  return {
    version: agent.prompt_version,
    hash: agent.prompt_hash,
    display_path: promptDisplayPath(agent.org_id, agent.id),
    embeds: await snapshotPromptEmbeds(source, actor, agent.prompt),
    collections: await snapshotPromptCollections(source, actor, agent.prompt),
    has_embeds: collectPromptEmbeds(agent.prompt).length > 0,
  };
}

/** The embeds an agent's run meets in its Prompt, one level past what it inlines, and the inlined ones the agent cannot read. */
export type PromptEmbedRun = { steps: EmbedStep[]; unreachable: Set<string> };

/** How the agent's run walks the embeds of its Prompt, as the agent reads them. */
export async function promptEmbedRun(
  store: ArtifactStore,
  agent: Pick<AgentRow, "org_id" | "id" | "guild_id" | "name" | "prompt">,
): Promise<PromptEmbedRun> {
  const source = embedSource(store);
  const actor = promptEmbedActor(agent.org_id, agent);
  const steps = await walkPromptEmbeds(agent.prompt, noteReader(source, actor), EMBED_DEPTH + 1);
  const hrefs = [...new Set(steps.filter((step) => step.inlined).map((step) => step.href))];
  const inspected = await Promise.all(hrefs.map((href) => inspectEmbed(source, actor, href)));
  return { steps, unreachable: new Set(inspected.filter((item) => !item.ok).map((item) => item.href)) };
}

/** The embeds of the agent's Prompt, and of the notes its run inlines, that do not resolve as the agent reads them. */
export async function brokenPromptEmbeds(
  store: ArtifactStore,
  agent: Pick<AgentRow, "org_id" | "id" | "guild_id" | "name" | "prompt">,
): Promise<string[]> {
  const inspected = await inspectPromptEmbeds(embedSource(store), promptEmbedActor(agent.org_id, agent), agent.prompt);
  return inspected.filter((item) => !item.ok).map((item) => item.href);
}
