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
 * A new agent's Task: its focus, else the `task.md` template under `templatesRoot`, else a
 * one-line default when there is no templates root or it holds no `task.md`.
 */
export function resolvePromptContent(seed: string, templatesRoot = ""): string {
  const focus = seed.trim();
  if (focus) {
    return `${focus}\n`;
  }
  return (templatesRoot ? readPromptTemplate(templatesRoot) : null) ?? FALLBACK_PROMPT;
}

/** The `task.md` template under `templatesRoot`; null when the file does not exist, and any other read failure thrown. */
function readPromptTemplate(templatesRoot: string): string | null {
  try {
    return readFileSync(path.join(templatesRoot, "task.md"), "utf8");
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
    kind: "task",
    path: "",
    key: "task.md",
  });
}

/** A new text for an agent's Task, and the version it replaces when the writer names one. */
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
 * Writes the agent's task inside the transaction `tx` runs. The text it replaces is kept as a
 * revision; a write that changes nothing returns the task as it is.
 */
async function writeAgentPromptInTransaction(
  tx: pg.PoolClient,
  actor: ArtifactActor,
  agentId: string,
  write: PromptWrite,
): Promise<AgentPromptRow> {
  const { content, expectedVersion } = write;
  if (!actor.operator) {
    throw new ArtifactError("task is not writable", 422);
  }
  if (Buffer.byteLength(content, "utf8") > WRITE_MAX_BYTES) {
    throw new ArtifactError("write exceeds 256 KB", 422);
  }
  const locked = await lockAgentPrompt(tx, actor.orgId, agentId);
  if (!locked) {
    throw new ArtifactError("task.md not found", 404);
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
  const task = await updateAgentPrompt(tx, locked, { text: content, hash }, now);
  if (!task) {
    throw new ArtifactError("version conflict", 409);
  }
  await recordFileChange(tx, actor, {
    orgId: task.org_id,
    promptAgentId: task.agent_id,
    displayPath: promptDisplayPath(task.org_id, task.agent_id),
    operation: "update",
    version: task.version,
  });
  return task;
}

/** A draft of an agent's Task: the text it proposes and the version of the Task it was built on. */
export type PromptDraft = { content: string; baseVersion: number };

/**
 * What publishing a draft did: nothing when the agent has no Task, when its Task is no longer at
 * the draft's version, or when the draft's text is the Task's; otherwise the Task as written.
 */
export type PromptPublish =
  | { outcome: "missing" }
  | { outcome: "conflict" }
  | { outcome: "unchanged" }
  | { outcome: "published"; task: AgentPromptRow };

/**
 * Writes a draft as the agent's Task inside the transaction `tx` runs, when the Task is still at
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
    const task = await writeAgentPromptInTransaction(tx, actor, agentId, {
      content: draft.content,
      expectedVersion: draft.baseVersion,
    });
    return { outcome: "published", task };
  } catch (error) {
    if (error instanceof ArtifactError && error.status === 409) {
      return { outcome: "conflict" };
    }
    throw error;
  }
}

/** A Task's text with its embeds inlined, or why the store refuses to inline them. */
export type PromptExpansion = { ok: true; text: string } | { ok: false; error: string };

/** An agent's Task as its next run reads it, and the Memory the run reads beside it. */
export type AgentPromptView = {
  /** The Task as the operator wrote it. */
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

/** `text` as the agent's run would read it as its Task: its embeds inlined as the agent reads them. ArtifactError past the embed budget. */
export async function expandPromptText(store: ArtifactStore, agent: AgentRow, text: string): Promise<string> {
  return inlinePromptEmbeds(embedSource(store), promptEmbedActor(agent.org_id, agent), text);
}

/** A Task's text with its embeds inlined as `actor` reads them, or the message of the ArtifactError that refuses inlining them. */
export async function expandPromptEmbeds(source: EmbedSource, actor: ArtifactActor, task: string): Promise<PromptExpansion> {
  try {
    return { ok: true, text: await inlinePromptEmbeds(source, actor, task) };
  } catch (error) {
    if (error instanceof ArtifactError) {
      return { ok: false, error: error.message };
    }
    throw error;
  }
}

/** The agent's Task, inlined as its next run reads it, with the agent's Memory. */
export async function agentPrompt(store: ArtifactStore, agent: AgentRow): Promise<AgentPromptView> {
  return readAgentPrompt(store, embedSource(store), agent);
}

/**
 * The agent's Task as the operator `viewer` is shown it: inlined as its next run reads it, but with
 * the unreachable marker in place of each note, file, or table hidden from the viewer; with the
 * agent's Memory.
 */
export async function agentPromptShownTo(store: ArtifactStore, viewer: ArtifactActor, agent: AgentRow): Promise<AgentPromptView> {
  return readAgentPrompt(store, embedSourceShownTo(store, viewer), agent);
}

/** The agent's Task with its embeds inlined from `source` as the agent reads them, with the agent's Memory. */
async function readAgentPrompt(store: ArtifactStore, source: EmbedSource, agent: AgentRow): Promise<AgentPromptView> {
  const expanded = await expandPromptEmbeds(source, promptEmbedActor(agent.org_id, agent), agent.task);
  const memory = await getMemoryRow(store, promptEmbedActor(agent.org_id, agent), agent.id);
  return {
    text: agent.task,
    version: agent.task_version,
    hash: agent.task_hash,
    displayPath: promptDisplayPath(agent.org_id, agent.id),
    hasEmbeds: collectPromptEmbeds(agent.task).length > 0,
    expanded,
    memory,
    memoryText: storedMemoryText(memory),
  };
}

/**
 * Where a run's Task comes from: its version, hash and display path, and the notes and
 * collections it embeds as the agent reads them.
 */
export async function promptSnapshot(store: ArtifactStore, agent: AgentRow): Promise<RunPromptSource> {
  const source = embedSource(store);
  const actor = promptEmbedActor(agent.org_id, agent);
  return {
    version: agent.task_version,
    hash: agent.task_hash,
    display_path: promptDisplayPath(agent.org_id, agent.id),
    embeds: await snapshotPromptEmbeds(source, actor, agent.task),
    collections: await snapshotPromptCollections(source, actor, agent.task),
    has_embeds: collectPromptEmbeds(agent.task).length > 0,
  };
}

/** The embeds an agent's run meets in its Task, one level past what it inlines, and the inlined ones the agent cannot read. */
export type PromptEmbedRun = { steps: EmbedStep[]; unreachable: Set<string> };

/** How the agent's run walks the embeds of its Task, as the agent reads them. */
export async function promptEmbedRun(
  store: ArtifactStore,
  agent: Pick<AgentRow, "org_id" | "id" | "guild_id" | "name" | "task">,
): Promise<PromptEmbedRun> {
  const source = embedSource(store);
  const actor = promptEmbedActor(agent.org_id, agent);
  const steps = await walkPromptEmbeds(agent.task, noteReader(source, actor), EMBED_DEPTH + 1);
  const hrefs = [...new Set(steps.filter((step) => step.inlined).map((step) => step.href))];
  const inspected = await Promise.all(hrefs.map((href) => inspectEmbed(source, actor, href)));
  return { steps, unreachable: new Set(inspected.filter((item) => !item.ok).map((item) => item.href)) };
}

/** The embeds of the agent's Task, and of the notes its run inlines, that do not resolve as the agent reads them. */
export async function brokenPromptEmbeds(
  store: ArtifactStore,
  agent: Pick<AgentRow, "org_id" | "id" | "guild_id" | "name" | "task">,
): Promise<string[]> {
  const inspected = await inspectPromptEmbeds(embedSource(store), promptEmbedActor(agent.org_id, agent), agent.task);
  return inspected.filter((item) => !item.ok).map((item) => item.href);
}
