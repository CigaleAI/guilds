import { createHash } from "node:crypto";
import { hashArtifactContent, type ArtifactStore } from "../artifacts/store.js";
import { updateGuildText } from "../guilds/service.js";
import type { Schedules } from "../schedules/service.js";
import { validateGuildTextPatch, type GuildTextPatch } from "../guilds/validation.js";
import { STUDIO_ACCESS_TOOLS, applyAccess, reviewAccess, reviewAccessRequest } from "./access.js";
import { LostGuildFocusError, StudioConflictError, StudioError, StudioNotFoundError, StudioUnprocessableError, artifactRefusal } from "./errors.js";
import type { StudioOrigin } from "../lib/change-actor.js";
import { studioActor, type StudioOperator } from "./actor.js";
import { decodeStudioArguments } from "./arguments.js";
import {
  EditAccessArguments,
  EditAgentProfileArguments,
  EditCollectionArguments,
  EditFileAccessArguments,
  EditGuildArguments,
  EditMemoryArguments,
  EditNoteArguments,
  EditRoutineArguments,
} from "./edit-arguments.js";
import { STUDIO_CROSS_GUILD_EDIT_TOOLS, applyCrossGuildEdit, reviewCrossGuildEdit } from "./cross-guild-edits.js";
import type { AgentProfileChange } from "../agents/service.js";
import type { NotesStore } from "../notes/store.js";
import type { ItemAccessChange } from "../artifacts/access-lists.js";
import {
  assertBound,
  assertContent,
  awaitOperator,
  lineDelta,
  parseEditWidget,
  requireReason,
  type RecordedEdit,
  type StudioEdit,
  type StudioEditWidget,
} from "./edit-request.js";
import { STUDIO_NOTE_TOOL, applyNote, loadNoteBase, reviewRecordedNote } from "./note-edits.js";
import { STUDIO_TABLE_TOOL, applyTable, reviewTable } from "./tables.js";
import { STUDIO_ROUTINE_TOOL, applyRoutine, reviewRoutine, type RoutineCall } from "./routines.js";
import type { RoutineChange } from "../schedules/operator.js";
import { getAgent, type AgentRow } from "../db/agents.js";
import { getGuild, type GuildRow } from "../db/guilds.js";
import { isJsonObject, type JsonObject } from "../lib/json.js";
import type { Queryable } from "../db/pg.js";
import { getConversationMessage, updateConversationMessage, type ConversationMessageRow } from "../db/conversations.js";
import type { ConversationMessageMetadata, ToolCall } from "../db/schema/index.js";
import { writeNoteAt } from "../artifacts/notes.js";
import { readMemoryVersion, writeMemory } from "../artifacts/memory.js";

export const STUDIO_EDIT_TOOLS = [
  "studio_edit_memory",
  STUDIO_NOTE_TOOL,
  "studio_edit_guild",
  STUDIO_TABLE_TOOL,
  ...STUDIO_ACCESS_TOOLS,
  STUDIO_ROUTINE_TOOL,
  ...STUDIO_CROSS_GUILD_EDIT_TOOLS,
] as const;
export type StudioEditTool = (typeof STUDIO_EDIT_TOOLS)[number];

export type StudioEditStatus = "pending" | "applied" | "declined";

export type GuildText = { about: string; description: string };

// The live content a proposal replaces, in the shape its kind compares.
export type EditBase =
  | { kind: "memory"; agentId: string; agentName: string; guildId: string; version: number; content: string }
  | {
      kind: "note";
      displayPath: string;
      title: string | null;
      guildId: string;
      version: number;
      content: string;
    }
  | { kind: "guild"; guildId: string; guildName: string; text: GuildText };

/** The stores a Studio edit reads and writes through. */
export type EditDeps = {
  db: Queryable;
  artifacts: ArtifactStore;
  schedules: Schedules;
  /** Moves a renamed agent's notes folder; absent where agents have none. */
  notes?: Pick<NotesStore, "renameAgent"> | undefined;
  isAgentBusy?: ((agentId: string) => boolean) | undefined;
  isDeletingGuild?: ((guildId: string) => boolean) | undefined;
};

/** The Studio session an edit belongs to, and the operator who proposes or applies it. */
export type EditScope = StudioOperator & {
  /** The Studio session the edits belong to. */
  sessionId: string;
  /** The coach message being applied; set by `applyEdit` so every write links to it. */
  origin?: StudioOrigin;
};

export function guildTextHash(text: GuildText): string {
  return createHash("sha256").update(JSON.stringify([text.about, text.description]), "utf8").digest("hex");
}

/** The agent's Memory as the operator reads it; an agent without one has an empty Memory at version 0. */
export async function loadMemoryBase(
  deps: EditDeps,
  scope: EditScope,
  agent: Pick<AgentRow, "id" | "name">,
): Promise<EditBase> {
  const memory = await readMemoryVersion(
    deps.artifacts,
    studioActor(scope, { agentId: agent.id }),
    agent.id,
  );
  return {
    kind: "memory",
    agentId: agent.id,
    agentName: agent.name,
    guildId: scope.sourceGuildId,
    version: memory.version,
    content: memory.content,
  };
}

export async function loadGuildBase(deps: EditDeps, scope: EditScope): Promise<EditBase> {
  const guild = await getGuild(deps.db, scope.sourceGuildId);
  if (!guild || guild.org_id !== scope.orgId) {
    throw new StudioUnprocessableError("source guild not found");
  }
  return {
    kind: "guild",
    guildId: guild.id,
    guildName: guild.name,
    text: { about: guild.about, description: guild.description },
  };
}

/**
 * What a Memory, note, or guild edit proposes, and why: the complete text, or the guild's about
 * and description it sets.
 */
export type TextEditArguments = {
  content?: string;
  about?: string;
  description?: string;
  reason: string;
};

/** The guild text a studio_edit_guild call sets: each of about and description it gives. */
function guildTextPatch(args: TextEditArguments): GuildTextPatch {
  return {
    ...(args.about !== undefined ? { about: args.about } : {}),
    ...(args.description !== undefined ? { description: args.description } : {}),
  };
}

type GuildBase = Extract<EditBase, { kind: "guild" }>;

type MemoryBase = Extract<EditBase, { kind: "memory" }>;

type NoteBase = Extract<EditBase, { kind: "note" }>;

const GUILD_TEXT_FIELDS = ["about", "description"] as const;

/** The guild text a studio_edit_guild call asks for, validated and laid over the live text. */
function proposedGuildText(base: GuildBase, args: TextEditArguments): GuildText {
  const patch = guildTextPatch(args);
  if (patch.about === undefined && patch.description === undefined) {
    throw new StudioUnprocessableError("studio_edit_guild requires about, description, or both");
  }
  return { ...base.text, ...validateGuildTextPatch(patch) };
}

/** The complete replacement text a Memory or note edit asks for. */
function proposedContent(args: TextEditArguments): string {
  if (args.content === undefined) {
    throw new StudioUnprocessableError("content is required: the complete replacement text");
  }
  assertContent(args.content);
  return args.content;
}

// The complete replacement a tool call asks for, validated against its base.
export function proposedFor(base: EditBase, args: TextEditArguments): string | GuildText {
  return base.kind === "guild" ? proposedGuildText(base, args) : proposedContent(args);
}

function baseHash(base: EditBase): string {
  return base.kind === "guild" ? guildTextHash(base.text) : hashArtifactContent(base.content);
}

function titleOf(base: EditBase): string {
  if (base.kind === "memory") return `Edit ${base.agentName}'s Memory`;
  if (base.kind === "note") return `Edit ${base.title || base.displayPath.split("/").pop() || "note"}`;
  return `Edit ${base.guildName} description`;
}

/** The hashes that bind an edit to the live content and to its proposal. */
type EditHashes = { base_hash: string; proposed_hash: string };

/** The hashes of the live content and the proposal, which must differ for there to be an edit. */
function editHashes(fromHash: string, toHash: string): EditHashes {
  if (fromHash === toHash) {
    throw new StudioUnprocessableError("the proposed content equals the live content; nothing to edit");
  }
  return { base_hash: fromHash, proposed_hash: toHash };
}

/** What a text edit asks for: the change, and the reason the coach gives for it. */
type ReasonedEdit = { edit: StudioEdit; reason: string };

/** What an edit of `base` to the proposal `args` asks for changes. */
function bodyEdit(base: EditBase, args: TextEditArguments): ReasonedEdit {
  if (base.kind === "guild") {
    const proposed = proposedGuildText(base, args);
    const reason = requireReason(args.reason);
    const hashes = editHashes(guildTextHash(base.text), guildTextHash(proposed));
    return {
      reason,
      edit: {
        kind: "guild",
        target: { guild_id: base.guildId, guild_name: base.guildName },
        fields: GUILD_TEXT_FIELDS.filter((field) => proposed[field] !== base.text[field]),
        ...hashes,
        lines: lineDelta(`${base.text.about}\n${base.text.description}`, `${proposed.about}\n${proposed.description}`),
      },
    };
  }
  const proposed = proposedContent(args);
  const reason = requireReason(args.reason);
  const bound = {
    base_version: base.version,
    ...editHashes(hashArtifactContent(base.content), hashArtifactContent(proposed)),
    lines: lineDelta(base.content, proposed),
  };
  return {
    reason,
    edit:
      base.kind === "memory"
        ? { kind: "memory", target: { agent_id: base.agentId, agent_name: base.agentName }, ...bound }
        : { kind: "note", target: { display_path: base.displayPath, title: base.title }, ...bound },
  };
}

// The widget an edit tool returns. It carries hashes and line counts, not the
// content: the proposal stays in the tool call arguments.
export function editRequest(
  base: EditBase,
  args: TextEditArguments,
  expectedVersion: number | null,
): StudioEditWidget {
  if (base.kind !== "guild" && expectedVersion !== null && expectedVersion !== base.version) {
    throw new StudioConflictError(
      `base_version ${expectedVersion} is stale; the live version is ${base.version}. Read it again and rebuild the edit.`,
    );
  }
  const { edit, reason } = bodyEdit(base, args);
  return awaitOperator(titleOf(base), reason, edit);
}

// A table tool's widget: the table it creates, changes, or deletes, and what
// applying does to its records and readers.
export async function tableEditRequest(
  deps: EditDeps,
  scope: EditScope,
  args: EditCollectionArguments,
): Promise<StudioEditWidget> {
  const reason = requireReason(args.reason);
  const review = await reviewTable(deps, scope, args, null);
  return awaitOperator(review.title, reason, {
    kind: "collection",
    action: review.action,
    target: review.target,
    base_hash: review.baseHash,
    proposed_hash: review.proposedHash,
    lines: lineDelta(review.live, review.proposed),
    effects: review.effects,
  });
}

// A routine tool's widget: the routine it creates, changes, or deletes, and
// when the agent wakes after applying.
export async function routineEditRequest(
  deps: EditDeps,
  scope: EditScope,
  call: RoutineCall,
): Promise<StudioEditWidget> {
  const reason = requireReason(call.args.reason);
  const review = await reviewRoutine(deps, scope, call);
  return awaitOperator(review.title, reason, {
    kind: "routine",
    action: review.action,
    target: review.target,
    base_hash: review.baseHash,
    proposed_hash: review.proposedHash,
    lines: lineDelta(review.live, review.proposed),
    effects: review.effects,
  });
}

// An access tool's widget: the agent's access before and after, and what applying does.
export async function accessEditRequest(
  deps: EditDeps,
  scope: EditScope,
  agentId: string,
  args: EditAccessArguments,
): Promise<StudioEditWidget> {
  const reason = requireReason(args.reason);
  const review = await reviewAccessRequest(deps, scope, agentId, args);
  return awaitOperator(review.title, reason, {
    kind: "access",
    target: review.target,
    base_hash: review.baseHash,
    proposed_hash: review.proposedHash,
    lines: lineDelta(review.live, review.proposed),
    effects: review.effects,
    changes: review.changes,
    widens: review.widens,
  });
}

// ---------------------------------------------------------------------------
// Operator side: read and resolve one edit request by its tool message seq.

export type EditRecord = RecordedEdit & {
  seq: number;
  toolName: StudioEditTool;
  toolCallId: string;
  widget: StudioEditWidget;
  metadata: ConversationMessageMetadata;
};

/** `edit` beside the recorded call `args` that proposed it, decoded as its tool decodes them. */
function recordedEdit(edit: StudioEdit, args: JsonObject): RecordedEdit {
  switch (edit.kind) {
    case "memory":
      return { kind: edit.kind, edit, args: decodeStudioArguments(EditMemoryArguments, args) };
    case "note":
      return { kind: edit.kind, edit, args: decodeStudioArguments(EditNoteArguments, args) };
    case "guild":
      return { kind: edit.kind, edit, args: decodeStudioArguments(EditGuildArguments, args) };
    case "collection":
      return { kind: edit.kind, edit, args: decodeStudioArguments(EditCollectionArguments, args) };
    case "routine":
      return { kind: edit.kind, edit, args: decodeStudioArguments(EditRoutineArguments, args) };
    case "access":
      return { kind: edit.kind, edit, args: decodeStudioArguments(EditAccessArguments, args) };
    case "file_access":
      return { kind: edit.kind, edit, args: decodeStudioArguments(EditFileAccessArguments, args) };
    case "agent_profile":
      return { kind: edit.kind, edit, args: decodeStudioArguments(EditAgentProfileArguments, args) };
  }
}

/** A tool call's arguments as an object, or null when they are not one. */
function parseArguments(text: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isEditTool(name: string): name is StudioEditTool {
  return STUDIO_EDIT_TOOLS.some((tool) => tool === name);
}

/** The call of an assistant message in `messages` with the id `callId`. */
function callById(messages: ConversationMessageRow[], callId: string): ToolCall | undefined {
  for (const { payload } of messages) {
    const call = payload.role === "assistant" ? payload.tool_calls?.find((item) => item.id === callId) : undefined;
    if (call) {
      return call;
    }
  }
  return undefined;
}

/** A recorded call of an edit tool: the tool, and its arguments as an object. */
type EditToolCall = { name: StudioEditTool; args: JsonObject };

/**
 * The edit tool call of an assistant message in `messages` with the id `callId`; null when there is
 * none, it calls another tool, or its arguments are not an object.
 */
function findEditCall(messages: ConversationMessageRow[], callId: string): EditToolCall | null {
  const call = callById(messages, callId);
  const args = call ? parseArguments(call.function.arguments) : null;
  if (!call || !args || !isEditTool(call.function.name)) {
    return null;
  }
  return { name: call.function.name, args };
}

/** The edit request the tool message at `seq` holds, beside the edit tool call it answers. */
export function findEditRecord(messages: ConversationMessageRow[], seq: number): EditRecord {
  const message = messages.find((row) => row.seq === seq);
  const payload = message?.payload;
  if (!message || payload?.role !== "tool") {
    throw new StudioNotFoundError("edit request not found");
  }
  const widget = parseEditWidget(payload.content);
  const call = findEditCall(messages, payload.tool_call_id);
  if (!widget || !call) {
    throw new StudioNotFoundError("edit request not found");
  }
  return {
    ...recordedEdit(widget.edit, call.args),
    seq,
    toolName: call.name,
    toolCallId: payload.tool_call_id,
    widget,
    metadata: message.metadata,
  };
}

export function editStatus(record: EditRecord): StudioEditStatus {
  return record.metadata.edit_status ?? "pending";
}

/** The live content a Memory, note body, or guild text edit replaces. */
async function loadBaseFor(deps: EditDeps, scope: EditScope, edit: StudioEdit): Promise<EditBase> {
  switch (edit.kind) {
    case "memory": {
      const agent = await getAgent(deps.db, edit.target.agent_id);
      if (!agent || agent.guild_id !== scope.sourceGuildId) {
        throw new StudioUnprocessableError("agent is not in the source guild");
      }
      return loadMemoryBase(deps, scope, agent);
    }
    case "note":
      return loadNoteBase(deps, scope, edit.target.display_path);
    case "guild":
      return loadGuildBase(deps, scope);
    default:
      throw new StudioNotFoundError("edit request not found");
  }
}

function liveContent(base: EditBase): string | GuildText {
  return base.kind === "guild" ? base.text : base.content;
}

/** A reviewed edit: its target before and after as text, what applying does, and the hash of what it read. */
type ReviewedEdit = { live: string; proposed: string; effects: string[]; baseHash: string };

/**
 * The review of a table, routine, access, or note create or delete edit, run against the live
 * target; null for an edit that replaces a Memory, a note body, or the guild's text.
 */
function reviewerOf(deps: EditDeps, scope: EditScope, recorded: RecordedEdit): (() => Promise<ReviewedEdit>) | null {
  switch (recorded.kind) {
    case "collection": {
      const { edit, args } = recorded;
      return () => reviewTable(deps, scope, args, edit.target);
    }
    case "routine": {
      const { edit, args } = recorded;
      return () => reviewRoutine(deps, scope, { args, agentId: edit.target.agent_id });
    }
    case "access": {
      const { edit, args } = recorded;
      return () => reviewAccess(deps, scope, edit.target.agent_id, args);
    }
    case "file_access":
    case "agent_profile":
      return () => reviewCrossGuildEdit(deps, scope, recorded);
    case "note": {
      const { edit, args } = recorded;
      return "action" in edit ? () => reviewRecordedNote(deps, scope, edit.action, args, edit.target) : null;
    }
    default:
      return null;
  }
}

/**
 * An edit request as the operator reviews it: what the widget asks for, the live target and the
 * proposal in the same shape, what applying does, whether the live target moved on, and how the
 * operator answered.
 */
export type StudioEditView = {
  seq: number;
  tool: StudioEditTool;
  status: StudioEditStatus;
  title: string;
  reason: string;
  edit: StudioEdit;
  live: string | GuildText | null;
  live_version: number | null;
  proposed: string | GuildText | null;
  effects?: string[];
  stale: boolean;
  error?: string;
  resolved_at?: string | null;
  applied_version?: number | null;
};

/** Which request an edit view shows, what it asks for, and when the operator answered it. */
type EditRequestView = Pick<StudioEditView, "seq" | "tool" | "status" | "title" | "reason" | "edit" | "resolved_at">;

/** The request `record` holds as every edit view shows it: what its widget asks for, and when it was answered. */
function editRequestView(record: EditRecord): EditRequestView {
  const status = editStatus(record);
  return {
    seq: record.seq,
    tool: record.toolName,
    status,
    title: record.widget.title,
    reason: record.widget.reason,
    edit: record.widget.edit,
    ...(status !== "pending" ? { resolved_at: record.metadata.edit_resolved_at ?? null } : {}),
  };
}

/**
 * The live content a Memory, note body, or guild text edit replaces, read now with the proposal
 * laid over it, or the refusal that stopped the read.
 */
export type LiveEditBase =
  | { state: "read"; base: EditBase; proposed: string | GuildText }
  | { state: "refused"; error: string };

/** The live content the edit `record` replaces, read whatever the request's status. */
async function readLiveEditBase(deps: EditDeps, scope: EditScope, record: EditRecord): Promise<LiveEditBase> {
  let base: EditBase;
  try {
    base = await loadBaseFor(deps, scope, record.widget.edit);
  } catch (caught) {
    if (!(caught instanceof StudioError)) throw caught;
    return { state: "refused", error: caught.message };
  }
  return { state: "read", base, proposed: proposedFor(base, record.args) };
}

/**
 * A Memory, note body, or guild text edit as the operator reviews it: the live content read for it
 * beside the proposal, and whether that content still matches the base the proposal was built on.
 */
export function formatContentEditView(record: EditRecord, live: LiveEditBase): StudioEditView {
  const request = editRequestView(record);
  const applied = request.status === "applied" ? { applied_version: record.metadata.edit_version ?? null } : {};
  if (live.state === "refused") {
    return { ...request, live: null, live_version: null, proposed: null, stale: true, error: live.error, ...applied };
  }
  const { base } = live;
  return {
    ...request,
    live: liveContent(base),
    live_version: base.kind === "guild" ? null : base.version,
    proposed: live.proposed,
    stale: baseHash(base) !== request.edit.base_hash,
    ...applied,
  };
}

/** An edit request as the operator reviews it, with its live target read or reviewed now. */
export async function viewEdit(deps: EditDeps, scope: EditScope, record: EditRecord): Promise<StudioEditView> {
  const reviewer = reviewerOf(deps, scope, record);
  if (reviewer) {
    return formatReviewedEditView(record, await reviewPendingEdit(record, reviewer));
  }
  return formatContentEditView(record, await readLiveEditBase(deps, scope, record));
}

/**
 * What the view of a table, routine, access, or note create or delete edit found: the review of a
 * pending request against its live target, the refusal that stopped it, or nothing for a resolved
 * request, whose target has moved on.
 */
export type LiveEditReview =
  | { state: "reviewed"; review: ReviewedEdit }
  | { state: "refused"; error: string }
  | { state: "resolved" };

/**
 * The edit `record` reviewed by `review` while it is pending; a resolved request is not reviewed
 * again. A lost guild focus is thrown, for the caller to clear.
 */
async function reviewPendingEdit(record: EditRecord, review: () => Promise<ReviewedEdit>): Promise<LiveEditReview> {
  if (editStatus(record) !== "pending") {
    return { state: "resolved" };
  }
  try {
    return { state: "reviewed", review: await review() };
  } catch (caught) {
    if (!(caught instanceof StudioError) || caught instanceof LostGuildFocusError) throw caught;
    return { state: "refused", error: caught.message };
  }
}

/**
 * A table, routine, access, or note create or delete edit as the operator reviews it: its target
 * before and after as text, what applying does, and whether the target moved on since the request.
 */
export function formatReviewedEditView(record: EditRecord, found: LiveEditReview): StudioEditView {
  const request = editRequestView(record);
  const version = record.metadata.edit_version;
  const applied = request.status === "applied" && version ? { applied_version: version } : {};
  switch (found.state) {
    case "reviewed": {
      const { review } = found;
      return {
        ...request,
        live: review.live,
        live_version: null,
        proposed: review.proposed,
        effects: review.effects,
        stale: review.baseHash !== request.edit.base_hash,
        ...applied,
      };
    }
    case "refused":
      return {
        ...request,
        live: null,
        live_version: null,
        proposed: null,
        effects: [],
        stale: true,
        error: found.error,
        ...applied,
      };
    case "resolved":
      return { ...request, live: null, live_version: null, proposed: null, effects: [], stale: false, ...applied };
  }
}

/** An agent an edit renamed, as it was, and the profile fields the edit wrote with its new name. */
export type AgentRename = { agent: AgentRow; change: AgentProfileChange & { name: string } };

/** What applying an edit wrote: the new version of a Memory or note, or what it changed and whom that is announced to. */
export type AppliedEdit = {
  version: number | null;
  guild?: GuildRow;
  routine?: RoutineChange;
  itemAccess?: { guildIds: string[]; change: ItemAccessChange };
  /** The guild of the agent whose profile changed. */
  agentGuildId?: string;
  renamedAgent?: AgentRename;
};

/** Applies a table, routine, access, or note create or delete edit; null for an edit that replaces content. */
async function applyReviewed(deps: EditDeps, scope: EditScope, recorded: RecordedEdit): Promise<AppliedEdit | null> {
  switch (recorded.kind) {
    case "routine": {
      const { edit, args } = recorded;
      const review = await reviewRoutine(deps, scope, { args, agentId: edit.target.agent_id });
      assertBound(review, edit, "routine");
      return { version: null, routine: await applyRoutine(deps, scope, review.plan) };
    }
    case "collection": {
      const { edit, args } = recorded;
      const review = await reviewTable(deps, scope, args, edit.target);
      assertBound(review, edit, "table");
      await applyTable(deps, scope, review.plan);
      return { version: null };
    }
    case "access": {
      const { edit, args } = recorded;
      const review = await reviewAccess(deps, scope, edit.target.agent_id, args);
      assertBound(review, edit, "access");
      await applyAccess(deps, scope, edit.target.agent_id, review);
      return { version: null };
    }
    case "note": {
      const { edit, args } = recorded;
      if (!("action" in edit)) return null;
      const review = await reviewRecordedNote(deps, scope, edit.action, args, edit.target);
      assertBound(review, edit, "note");
      return { version: await applyNote(deps, scope, review.plan) };
    }
    case "file_access":
    case "agent_profile":
      return applyCrossGuildEdit(deps, scope, recorded);
    default:
      return null;
  }
}

/** Writes the guild text an edit proposes, refused when the proposal no longer matches its request. */
async function applyGuildText(
  deps: EditDeps,
  scope: EditScope,
  base: GuildBase,
  record: EditRecord,
): Promise<AppliedEdit> {
  if (guildTextHash(proposedGuildText(base, record.args)) !== record.widget.edit.proposed_hash) {
    throw new StudioConflictError("the proposal no longer matches its request");
  }
  const row = await updateGuildText(deps.db, base.guildId, guildTextPatch(record.args), studioActor(scope));
  if (!row) {
    throw new StudioUnprocessableError("source guild not found");
  }
  return { version: null, guild: row };
}

/** The complete text a Memory or note body edit proposes, refused when it no longer matches its request. */
function boundContent(record: EditRecord): string {
  const proposed = proposedContent(record.args);
  if (hashArtifactContent(proposed) !== record.widget.edit.proposed_hash) {
    throw new StudioConflictError("the proposal no longer matches its request");
  }
  return proposed;
}

/** Writes the Memory an edit proposes over the version it was built on, linked to the call that proposed it. */
async function applyMemory(
  deps: EditDeps,
  scope: EditScope,
  base: MemoryBase,
  record: EditRecord,
): Promise<AppliedEdit> {
  const content = boundContent(record);
  const toolCall = { id: record.toolCallId, name: record.toolName };
  try {
    const actor = { ...studioActor(scope, { agentId: base.agentId }), toolCall };
    const { row } = await writeMemory(deps.artifacts, actor, base.agentId, {
      content,
      detail: record.toolName,
      ...(base.version > 0 ? { expectedVersion: base.version } : {}),
    });
    return { version: row.version };
  } catch (error) {
    throw artifactRefusal(error);
  }
}

/** Writes the note body an edit proposes over the version it was built on, linked to the call that proposed it. */
async function applyNoteBody(
  deps: EditDeps,
  scope: EditScope,
  base: NoteBase,
  record: EditRecord,
): Promise<AppliedEdit> {
  const content = boundContent(record);
  const toolCall = { id: record.toolCallId, name: record.toolName };
  try {
    const actor = { ...studioActor(scope, { guildId: base.guildId }), toolCall };
    const written = await writeNoteAt(deps.artifacts, actor, base.displayPath, {
      content,
      expectedVersion: base.version,
    });
    return { version: written.row.version };
  } catch (error) {
    throw artifactRefusal(error);
  }
}

/** Writes the replacement a Memory, note body, or guild text edit proposes, over the base it was built on. */
async function applyContent(deps: EditDeps, scope: EditScope, record: EditRecord): Promise<AppliedEdit> {
  const base = await loadBaseFor(deps, scope, record.widget.edit);
  if (baseHash(base) !== record.widget.edit.base_hash) {
    throw new StudioConflictError("the live content changed since this edit was proposed");
  }
  switch (base.kind) {
    case "guild":
      return applyGuildText(deps, scope, base, record);
    case "memory":
      return applyMemory(deps, scope, base, record);
    case "note":
      return applyNoteBody(deps, scope, base, record);
  }
}

// Write the proposal as the operator, linked to the coach message that
// proposed it. The live content must still hash to the base the proposal was
// built on; anything else is a conflict.
export async function applyEdit(deps: EditDeps, live: EditScope, record: EditRecord): Promise<AppliedEdit> {
  const scope: EditScope = { ...live, origin: { sessionId: live.sessionId, seq: record.seq } };
  return (await applyReviewed(deps, scope, record)) ?? applyContent(deps, scope, record);
}

/** How the operator answered an edit request, and who answered it. */
export type EditResolution = {
  status: Exclude<StudioEditStatus, "pending">;
  version: number | null;
  userId: string | null;
};

export async function markEdit(
  db: Queryable,
  sessionId: string,
  record: EditRecord,
  resolution: EditResolution,
): Promise<void> {
  const message = await getConversationMessage(db, "studio", sessionId, record.seq);
  if (!message) return;
  await updateConversationMessage(db, "studio", {
    session_id: sessionId,
    seq: record.seq,
    payload: message.payload,
    metadata: {
      ...message.metadata,
      edit_status: resolution.status,
      edit_resolved_at: new Date().toISOString(),
      resolved_by_user_id: resolution.userId,
      ...(resolution.status === "applied" ? { edit_version: resolution.version } : {}),
    },
  });
}
