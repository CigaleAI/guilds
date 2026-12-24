import { createHash } from "node:crypto";
import {
  getMemoryRow as loadMemoryRow,
  insertMemoryRevision,
  insertMemoryRow,
  listMemoryRevisions,
  pruneMemoryRevisions,
  updateMemoryContent,
  type ArtifactRow,
  type HashedArtifactRow,
} from "../db/artifacts.js";
import { compareColumnTimestamps, formatColumnTimestamp } from "../db/codecs.js";
import { recordFileChange } from "../db/file-changes.js";
import { type Queryable, withTransaction } from "../db/pg.js";
import { ArtifactError } from "./errors.js";
import { HISTORY_ARCHIVE_SEGMENT, MEMORY_KEY, memoryDisplayPath, revisionDisplayPath } from "./paths.js";
import { assertBytes, hashArtifactContent, reachesAgent, type ArtifactStore, rowDisplayPath } from "./store.js";
import { MEMORY_REVISIONS_MAX, type ArtifactActor } from "./types.js";

/** The text an agent's Memory holds before anything writes it. */
export const EMPTY_MEMORY = "";

/** A previous Memory version as the operator reads it, with the file name the archive gives it. */
export type MemoryRevisionView = {
  id: string;
  content: string;
  display_path: string;
  path: string;
  replaced_at: string;
  replaced_by: { type: "user" | "agent" | "run"; id: string; name: string; detail: string };
};

/** A Memory write: the new text, why it changed, and the version it replaces when the writer read one. */
export type MemoryWrite = { content: string; detail: string; expectedVersion?: number };

/** A Memory as written: its display path and its row. */
export type WrittenMemory = { href: string; row: ArtifactRow };

/** Where an agent's Memory sits: its organisation, its guild, and the agent. */
export type MemoryOwner = { orgId: string; guildId: string; agentId: string };

/** The rows a new agent starts with: its empty Memory. */
export async function ensureAgentRows(store: ArtifactStore, actor: ArtifactActor, owner: MemoryOwner): Promise<void> {
  await createMemory(store, actor, owner);
}

/** Creates an agent's empty Memory, logging its creation against `actor`; a Memory it already has stays. */
async function createMemory(store: ArtifactStore, actor: ArtifactActor, owner: MemoryOwner): Promise<void> {
  await withTransaction(store.db, async (client) => {
    const now = new Date();
    const row = await insertMemoryRow(
      client,
      {
        org_id: owner.orgId,
        origin_guild_id: owner.guildId,
        agent_id: owner.agentId,
        key: MEMORY_KEY,
        content_text: EMPTY_MEMORY,
        content_hash: hashArtifactContent(EMPTY_MEMORY),
      },
      actor,
      now,
    );
    if (row) {
      await recordFileChange(client, actor, {
        orgId: row.org_id,
        artifactId: row.id,
        displayPath: rowDisplayPath(row),
        operation: "create",
        version: row.version,
        createdAt: now,
      });
    }
  });
}

/** The Memory text a prompt reads from the agent's Memory row: empty when it has none. */
export function storedMemoryText(row: HashedArtifactRow | null): string {
  return row?.content_text || EMPTY_MEMORY;
}

/** The agent's live Memory row with the hash of its text, read on `client` when one is given. */
export async function getMemoryRow(
  store: ArtifactStore,
  actor: ArtifactActor,
  agentId: string,
  client?: Queryable,
): Promise<HashedArtifactRow | null> {
  return loadMemoryRow(client ?? store.db, actor.orgId, agentId);
}

/** An agent's Memory as an actor reads it: the live version and its text. */
export type MemoryVersion = { version: number; content: string };

/** The agent's Memory as `actor` reads it in its organisation; version 0 and the empty text when the agent has no Memory row. */
export async function readMemoryVersion(
  store: ArtifactStore,
  actor: ArtifactActor,
  agentId: string,
): Promise<MemoryVersion> {
  const row = await getMemoryRow(store, actor, agentId);
  return { version: row?.version ?? 0, content: storedMemoryText(row) };
}

/**
 * Replaces the agent's Memory with `content`, archiving the text it replaces with `detail`, and
 * returns its display path with its row. An agent writes its own Memory; the operator writes any
 * it reaches. With `expectedVersion`, a write over another version is refused (409); the check and
 * the write hold the Memory row in one transaction. A write of the live text changes nothing.
 */
export async function writeMemory(
  store: ArtifactStore,
  actor: ArtifactActor,
  agentId: string,
  write: MemoryWrite,
): Promise<WrittenMemory> {
  if (!actor.operator && actor.agentId !== agentId) {
    throw new ArtifactError("memory is not writable", 422);
  }
  assertBytes(write.content);
  const created = await liveMemory(store, actor, agentId);
  return withTransaction(store.db, async (client) => {
    const live = await lockMemory(client, actor, agentId, created);
    if (write.expectedVersion !== undefined && live.version !== write.expectedVersion) {
      throw new ArtifactError("version conflict", 409);
    }
    return writeOverLive(client, actor, { live, agentId, detail: write.detail }, write.content);
  });
}

/** Locks the agent's Memory row on `client` until its transaction ends and reads it again. */
async function lockMemory(client: Queryable, actor: ArtifactActor, agentId: string, created: HashedArtifactRow): Promise<HashedArtifactRow> {
  await client.query("SELECT 1 FROM artifacts WHERE id = $1 FOR UPDATE", [created.id]);
  return (await loadMemoryRow(client, actor.orgId, agentId)) ?? created;
}

/** Writes `content` over the live Memory, or leaves it as it is when it already holds that text. */
async function writeOverLive(client: Queryable, actor: ArtifactActor, replaced: ReplacedMemory, content: string): Promise<WrittenMemory> {
  const { live } = replaced;
  if (live.content_hash === hashArtifactContent(content)) {
    return { href: rowDisplayPath(live), row: live };
  }
  return replaceMemory(client, actor, replaced, content);
}

/** Writes `content` over the live Memory on `client` and records the change. */
async function replaceMemory(client: Queryable, actor: ArtifactActor, replaced: ReplacedMemory, content: string): Promise<WrittenMemory> {
  const { live } = replaced;
  const hash = hashArtifactContent(content);
  const writtenAt = await archiveMemory(client, actor, replaced, new Date());
  const row = await updateMemoryContent(
    client,
    { id: live.id, content_text: content, search_text: MEMORY_KEY, content_hash: hash, written_at: writtenAt },
    actor,
  );
  const href = rowDisplayPath(row);
  await recordFileChange(client, actor, {
    orgId: row.org_id,
    artifactId: row.id,
    displayPath: href,
    operation: "update",
    version: row.version,
  });
  return { href, row };
}

/**
 * The Memory versions a run keeps in `metadata.memory`: whether it was created tracking them, the
 * version its prompt showed or its last accepted write made, and the version a refusal showed it.
 */
export type RunMemoryState = { tracked?: boolean; seen_version?: number; conflict_version?: number };

/** A Memory write from a run: the write, the run, and the version the run says it writes over. */
export type RunMemoryWrite = MemoryWrite & { runId: string; baseVersion?: number };

/** A run's Memory write: written, or refused with the live Memory to merge into. */
export type RunMemoryResult = { written: WrittenMemory } | { refused: MemoryVersion };

/**
 * Whether a run's write over the `live` version is accepted. A run with a refusal standing
 * accepts only a write naming the live version; a run created before versions were tracked has no
 * `base_version` in its tool, so it may also write once the live version is still the refused one.
 * Without a refusal, a named version must be live, and an unnamed one is the version the run saw.
 */
export function acceptsRunMemoryWrite(state: RunMemoryState, live: number, baseVersion: number | undefined): boolean {
  if (state.conflict_version !== undefined) {
    return baseVersion === live || (!state.tracked && baseVersion === undefined && state.conflict_version === live);
  }
  if (baseVersion !== undefined) return baseVersion === live;
  return state.seen_version === live;
}

/**
 * Replaces the agent's Memory from a run when the run wrote over the live version, all in one
 * transaction that holds the Memory row and the run row: an accepted write records the version
 * it made as seen and clears a refusal; a refused one records the live version as the conflict
 * and returns the live Memory. A write of the live text changes no version.
 */
export async function writeRunMemory(store: ArtifactStore, actor: ArtifactActor, agentId: string, write: RunMemoryWrite): Promise<RunMemoryResult> {
  if (!actor.operator && actor.agentId !== agentId) {
    throw new ArtifactError("memory is not writable", 422);
  }
  assertBytes(write.content);
  const created = await liveMemory(store, actor, agentId);
  return withTransaction(store.db, async (client) => {
    const live = await lockMemory(client, actor, agentId, created);
    const run = await client.query<{ memory: RunMemoryState | null }>(
      "SELECT metadata->'memory' AS memory FROM runs WHERE id = $1 FOR UPDATE",
      [write.runId],
    );
    const state = run.rows[0]?.memory ?? {};
    if (!acceptsRunMemoryWrite(state, live.version, write.baseVersion)) {
      await setRunMemoryState(client, write.runId, { ...state, conflict_version: live.version });
      return { refused: { version: live.version, content: storedMemoryText(live) } };
    }
    const written = await writeOverLive(client, actor, { live, agentId, detail: write.detail }, write.content);
    const next: RunMemoryState = { ...state, seen_version: written.row.version };
    delete next.conflict_version;
    await setRunMemoryState(client, write.runId, next);
    return { written };
  });
}

/** Sets a run's `metadata.memory`. */
async function setRunMemoryState(client: Queryable, runId: string, state: RunMemoryState): Promise<void> {
  await client.query(`UPDATE runs SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{memory}', $2::jsonb) WHERE id = $1`, [runId, JSON.stringify(state)]);
}

/** The agent's Memory, created empty first when its guild is known and it has none. */
async function liveMemory(store: ArtifactStore, actor: ArtifactActor, agentId: string): Promise<HashedArtifactRow> {
  const existing = await loadMemoryRow(store.db, actor.orgId, agentId);
  if (existing) {
    return existing;
  }
  if (!actor.guildId) {
    throw new ArtifactError("memory.md not found", 404);
  }
  await createMemory(store, actor, { orgId: actor.orgId, guildId: actor.guildId, agentId });
  const created = await loadMemoryRow(store.db, actor.orgId, agentId);
  if (!created) {
    throw new ArtifactError("memory.md not found", 404);
  }
  return created;
}

/** The Memory a write replaces: its live row, its agent, and why it changed. */
type ReplacedMemory = { live: HashedArtifactRow; agentId: string; detail: string };

/** Archives the Memory text `live` holds, keeping the newest revisions; returns the stamp it is archived at. */
async function archiveMemory(
  client: Queryable,
  actor: ArtifactActor,
  replaced: ReplacedMemory,
  now: Date,
): Promise<string> {
  const { live, agentId, detail } = replaced;
  const writtenAt = await insertMemoryRevision(
    client,
    { org_id: live.org_id, agent_id: agentId, content_text: live.content_text ?? "", replaced_by_detail: detail },
    actor,
    now,
  );
  await pruneMemoryRevisions(client, live.org_id, agentId, MEMORY_REVISIONS_MAX);
  return writtenAt;
}

/** Previous memory versions, newest first. Only the operator reads them; agents never see the archive. */
export async function listRevisions(
  store: ArtifactStore,
  actor: ArtifactActor,
  agentId: string,
): Promise<MemoryRevisionView[]> {
  if (!actor.operator || !reachesAgent(actor, agentId)) {
    return [];
  }
  return (await listMemoryRevisions(store.db, actor.orgId, agentId)).map((row) => {
    const replacedAt = formatColumnTimestamp(row.replaced_at);
    const stampName = archiveStamp(replacedAt, row.replaced_by_name);
    return {
      id: row.id,
      content: row.content_text,
      display_path: revisionDisplayPath(actor.orgId, agentId, stampName),
      path: `${HISTORY_ARCHIVE_SEGMENT}/${stampName}`,
      replaced_at: replacedAt,
      replaced_by: {
        type: revisionActorType(row.replaced_by_type),
        id: row.replaced_by_id,
        name: row.replaced_by_name,
        detail: row.replaced_by_detail,
      },
    };
  });
}

function revisionActorType(value: string): MemoryRevisionView["replaced_by"]["type"] {
  return value === "agent" || value === "run" ? value : "user";
}

/** The archive file name of a revision: its UTC stamp and who replaced it. */
export function archiveStamp(replacedAt: string, source: string): string {
  const date = new Date(replacedAt);
  const stampName = date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const token = source.trim().replaceAll("/", "-").replaceAll(":", "-") || "unknown";
  return `${stampName}-${token}.md`;
}

// A memory timeline is the ordered list of versions an agent's memory has
// held. Revision rows archive the outgoing body and record who replaced it,
// so revision k holds version k-1 and names the author and time of version
// k. The live row is the newest version. The oldest archived version has no
// recorded author.

export type MemoryTimelineActor = {
  type: "user" | "agent" | "run" | "unknown";
  id: string | null;
  name: string | null;
  detail: string | null;
};

export type MemoryTimelineRevision = {
  id: string;
  content: string;
  display_path: string;
  replaced_at: string;
  replaced_by: { type: "user" | "agent" | "run"; id: string; name: string; detail: string };
};

/** How many lines a change added and removed. */
export type LineChanges = { added: number; removed: number };

export type MemoryTimelineEntry = {
  index: number;
  revision_id: string | null;
  archive_display_path: string | null;
  written_at: string | null;
  actor: MemoryTimelineActor;
  run_id: string | null;
  content: string;
  content_hash: string;
  previous_content: string | null;
  stats: LineChanges;
};

const UNKNOWN_ACTOR: MemoryTimelineActor = { type: "unknown", id: null, name: null, detail: null };

function hashText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function nonBlankMemoryLines(text: string): string[] {
  return text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "");
}

function lineMultisetDelta(before: string, after: string): LineChanges {
  const counts = new Map<string, number>();
  for (const line of nonBlankMemoryLines(before)) counts.set(line, (counts.get(line) ?? 0) - 1);
  for (const line of nonBlankMemoryLines(after)) counts.set(line, (counts.get(line) ?? 0) + 1);
  let added = 0;
  let removed = 0;
  for (const delta of counts.values()) {
    if (delta > 0) added += delta;
    else if (delta < 0) removed -= delta;
  }
  return { added, removed };
}

export function lineChangeStats(before: string, after: string): LineChanges {
  return lineMultisetDelta(before, after);
}

function chronologicalRevisions(revisions: MemoryTimelineRevision[]): MemoryTimelineRevision[] {
  return [...revisions].sort((left, right) => {
    const byTime = compareColumnTimestamps(left.replaced_at, right.replaced_at);
    return byTime !== 0 ? byTime : left.id.localeCompare(right.id);
  });
}

function actorWhoWroteVersion(writer: MemoryTimelineRevision | null): MemoryTimelineActor {
  if (!writer) {
    return UNKNOWN_ACTOR;
  }
  return {
    type: writer.replaced_by.type,
    id: writer.replaced_by.id,
    name: writer.replaced_by.name,
    detail: writer.replaced_by.detail,
  };
}

function runIdOfActor(actor: MemoryTimelineActor): string | null {
  return actor.type === "run" ? actor.id : null;
}

function changeStatsFromPrevious(previous: string | null, content: string): LineChanges {
  if (previous === null) {
    return { added: 0, removed: 0 };
  }
  return lineChangeStats(previous, content);
}

/** One version a Memory has held: its text, and the revision that archives it; null for the live version. */
type TimelineVersion = { content: string; revision: MemoryTimelineRevision | null };

/** The timeline entry of the version at `index`, against the version before it and the revision that names its writer. */
function timelineEntryAt(
  index: number,
  version: TimelineVersion,
  previousVersion: TimelineVersion | null,
  writer: MemoryTimelineRevision | null,
): MemoryTimelineEntry {
  const actor = actorWhoWroteVersion(writer);
  const previous = previousVersion?.content ?? null;
  return {
    index,
    revision_id: version.revision?.id ?? null,
    archive_display_path: version.revision?.display_path ?? null,
    written_at: writer?.replaced_at ?? null,
    actor,
    run_id: runIdOfActor(actor),
    content: version.content,
    content_hash: hashText(version.content),
    previous_content: previous,
    stats: changeStatsFromPrevious(previous, version.content),
  };
}

/** What a Memory has held: its live text, and the revisions archived before it. */
export type MemoryHistory = { live: { content: string }; revisions: MemoryTimelineRevision[] };

export function buildMemoryTimeline(args: MemoryHistory): MemoryTimelineEntry[] {
  const chronological = chronologicalRevisions(args.revisions);
  const versions: TimelineVersion[] = [
    ...chronological.map((revision) => ({ content: revision.content, revision })),
    { content: args.live.content, revision: null },
  ];
  const entries = versions.map((version, index) =>
    timelineEntryAt(
      index,
      version,
      index > 0 ? versions[index - 1]! : null,
      index > 0 ? chronological[index - 1]! : null,
    ),
  );
  return entries.reverse();
}

// A compact account of what a version changed: removed lines prefixed with
// "-", added lines with "+".
export function memoryDiffText(before: string, after: string): string {
  const prev = nonBlankMemoryLines(before);
  const next = nonBlankMemoryLines(after);
  const removed = prev.filter((line) => !next.includes(line));
  const added = next.filter((line) => !prev.includes(line));
  return [...removed.map((line) => `- ${line}`), ...added.map((line) => `+ ${line}`)].join("\n");
}

/** Every version an agent's Memory has held, newest first, with its display path and the live version and hash. */
export type MemoryTimeline = {
  displayPath: string;
  /** The live Memory's version and the hash of its text; null when the agent has no Memory. */
  live: { version: number; contentHash: string } | null;
  entries: MemoryTimelineEntry[];
};

/** The agent's Memory as the actor reads its versions: the archived ones only reach an operator. */
export async function memoryTimeline(store: ArtifactStore, actor: ArtifactActor, agentId: string): Promise<MemoryTimeline> {
  const live = await getMemoryRow(store, actor, agentId);
  const revisions = await listRevisions(store, actor, agentId);
  return {
    displayPath: memoryDisplayPath(actor.orgId, agentId),
    live: live ? { version: live.version, contentHash: live.content_hash } : null,
    entries: buildMemoryTimeline({ live: { content: live?.content_text ?? "" }, revisions }),
  };
}
