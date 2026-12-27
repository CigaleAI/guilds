// The request an edit tool returns instead of writing: the reason it gives, the content it may carry,
// its line counts, and the widget the turn pauses on until the operator applies or declines it.

import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { WRITE_MAX_BYTES } from "../artifacts/types.js";
import type { ConversationMessageRow } from "../db/conversations.js";
import type { JsonValue } from "../lib/json.js";
import { CATALOG_KINDS } from "../access/index.js";
import { offeredToolName } from "../seed/catalog.js";
import { studioChoice } from "./arguments.js";
import { ACCESS_SETTINGS } from "./edit-arguments.js";
import { StudioUnprocessableError } from "./errors.js";

// An edit tool never writes. It returns this widget; the turn pauses until
// the operator applies or declines the proposal from the Studio log.
export const STUDIO_EDIT_WIDGET = "studio_edit_request";

/** The lines an edit adds and removes. */
const LineCounts = Type.Object({ added: Type.Number(), removed: Type.Number() });

const Action = Type.Union([Type.Literal("create"), Type.Literal("edit"), Type.Literal("delete")]);

/** The agent whose Memory or access an edit changes. */
const AgentTarget = Type.Object({ agent_id: Type.String(), agent_name: Type.String() });

/** The note whose body an edit replaces. */
const NoteTarget = Type.Object({ display_path: Type.String(), title: Type.Union([Type.String(), Type.Null()]) });

/** The note a create or delete names; a note created for one agent names that agent. */
const NoteLifecycleTarget = Type.Object({
  display_path: Type.String(),
  title: Type.Union([Type.String(), Type.Null()]),
  agent_id: Type.Optional(Type.String()),
});

/** The guild whose text an edit replaces. */
const GuildTarget = Type.Object({ guild_id: Type.String(), guild_name: Type.String() });

/** The table an edit creates, changes, or deletes; a create has no id yet. */
const CollectionTarget = Type.Object({
  collection_id: Type.Union([Type.String(), Type.Null()]),
  name: Type.String(),
  scope: Type.Union([Type.Literal("guild"), Type.Literal("org")]),
  display_path: Type.String(),
});

/** The routine an edit creates, changes, or deletes; a create has no id yet. */
const RoutineTarget = Type.Object({
  agent_id: Type.String(),
  agent_name: Type.String(),
  schedule_id: Type.Union([Type.String(), Type.Null()]),
  description: Type.String(),
});

/** One overlay an access edit writes: a native tool, a connection, or one tool of a connection, and how it sets it. */
const AccessChange = Type.Object({
  kind: studioChoice(CATALOG_KINDS),
  id: Type.String(),
  label: Type.String(),
  setting: studioChoice(ACCESS_SETTINGS),
});

// Every edit binds the live content by its hash and the proposal by its own,
// and counts the lines it adds and removes.
const Bound = {
  base_hash: Type.String(),
  proposed_hash: Type.String(),
  lines: LineCounts,
};

const MemoryEdit = Type.Object({ kind: Type.Literal("memory"), target: AgentTarget, base_version: Type.Number(), ...Bound });

const NoteBodyEdit = Type.Object({ kind: Type.Literal("note"), target: NoteTarget, base_version: Type.Number(), ...Bound });

const NoteLifecycleEdit = Type.Object({
  kind: Type.Literal("note"),
  action: Type.Union([Type.Literal("create"), Type.Literal("delete")]),
  target: NoteLifecycleTarget,
  base_version: Type.Optional(Type.Number()),
  ...Bound,
  effects: Type.Array(Type.String()),
});

const GuildEdit = Type.Object({
  kind: Type.Literal("guild"),
  target: GuildTarget,
  fields: Type.Array(Type.Union([Type.Literal("about"), Type.Literal("description")])),
  ...Bound,
});

const CollectionEdit = Type.Object({
  kind: Type.Literal("collection"),
  action: Action,
  target: CollectionTarget,
  ...Bound,
  effects: Type.Array(Type.String()),
});

const RoutineEdit = Type.Object({
  kind: Type.Literal("routine"),
  action: Action,
  target: RoutineTarget,
  ...Bound,
  effects: Type.Array(Type.String()),
});

const AccessEdit = Type.Object({
  kind: Type.Literal("access"),
  target: AgentTarget,
  ...Bound,
  effects: Type.Array(Type.String()),
  changes: Type.Array(AccessChange),
  widens: Type.Boolean(),
});

const StudioEditSchema = Type.Union([
  MemoryEdit,
  NoteBodyEdit,
  NoteLifecycleEdit,
  GuildEdit,
  CollectionEdit,
  RoutineEdit,
  AccessEdit,
]);

/** The widget an edit tool returns: what the edit changes, keyed on its `kind`, and why. */
const StudioEditWidgetSchema = Type.Object({
  widget: Type.Literal(STUDIO_EDIT_WIDGET),
  await_operator: Type.Literal(true),
  status: Type.Literal("awaiting_operator"),
  title: Type.String(),
  reason: Type.String(),
  edit: StudioEditSchema,
  hint: Type.String(),
});

export type LineCounts = Static<typeof LineCounts>;
export type AccessChange = Static<typeof AccessChange>;
export type AgentTarget = Static<typeof AgentTarget>;
export type NoteLifecycleTarget = Static<typeof NoteLifecycleTarget>;
export type CollectionTarget = Static<typeof CollectionTarget>;
export type RoutineTarget = Static<typeof RoutineTarget>;

/** What one edit request changes: a Memory, a note, the guild's text, a table, a routine, or an agent's access. */
export type StudioEdit = Static<typeof StudioEditSchema>;

/** A note create or delete; a note edit replaces the body and carries no action. */
export type NoteLifecycleEdit = Static<typeof NoteLifecycleEdit>;

/** A change to the native tools, connections, and connection tools an agent is offered. */
export type AccessEdit = Static<typeof AccessEdit>;

export type StudioEditWidget = Static<typeof StudioEditWidgetSchema>;

/** The edit request a tool message's content holds, or null when it holds none. */
export function parseEditWidget(content: string): StudioEditWidget | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  return Value.Check(StudioEditWidgetSchema, parsed) ? parsed : null;
}

/** `change` naming its native tool as it is offered; `change` itself when it already does or is of another kind. */
function offeredAccessChange(change: AccessChange): AccessChange {
  if (change.kind !== "native_tool") return change;
  const id = offeredToolName(change.id);
  const label = offeredToolName(change.label);
  return id === change.id && label === change.label ? change : { ...change, id, label };
}

/**
 * `edit` with the native tools of an access edit under the names they are offered by; `edit` itself
 * when none is renamed. An access edit proposed before the routine tools were named `routines_*`
 * is stored with their `schedule_*` names, while Studio lists each tool by its offered name.
 */
export function offeredAccessEdit(edit: StudioEdit): StudioEdit {
  if (edit.kind !== "access") return edit;
  const changes = edit.changes.map(offeredAccessChange);
  return changes.some((change, index) => change !== edit.changes[index]) ? { ...edit, changes } : edit;
}

/** `message` as Studio shows it: an open access proposal names its native tools as they are offered. */
function projectOpenAccessProposal(message: ConversationMessageRow): ConversationMessageRow {
  const { payload, metadata } = message;
  if (payload.role !== "tool" || metadata.edit_status !== undefined) return message;
  const widget = parseEditWidget(payload.content);
  if (!widget) return message;
  const edit = offeredAccessEdit(widget.edit);
  return edit === widget.edit ? message : { ...message, payload: { ...payload, content: JSON.stringify({ ...widget, edit }) } };
}

/**
 * A session's messages as Studio shows them: each open access proposal names its native tools as
 * they are offered (`offeredAccessEdit`), so it matches the tools Studio lists. Every other message,
 * a decided proposal among them, is the stored one. Applying and declining read the stored messages.
 */
export function projectOpenAccessProposals(messages: readonly ConversationMessageRow[]): ConversationMessageRow[] {
  return messages.map(projectOpenAccessProposal);
}

/** The hash an edit binds a value by: of its JSON text. */
export function jsonHash(value: JsonValue): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

/** The lines an edit adds and removes, each line counted as often as it occurs. */
export function lineDelta(before: string, after: string): LineCounts {
  const count = (lines: string[]) => {
    const map = new Map<string, number>();
    for (const line of lines) map.set(line, (map.get(line) ?? 0) + 1);
    return map;
  };
  const a = count(before ? before.split("\n") : []);
  const b = count(after ? after.split("\n") : []);
  let removed = 0;
  let added = 0;
  for (const [line, n] of a) removed += Math.max(0, n - (b.get(line) ?? 0));
  for (const [line, n] of b) added += Math.max(0, n - (a.get(line) ?? 0));
  return { added, removed };
}

export function assertContent(content: string): void {
  if (Buffer.byteLength(content, "utf8") > WRITE_MAX_BYTES) {
    throw new StudioUnprocessableError("content exceeds the 256 KiB artifact write limit");
  }
}

/** The reason an edit gives, trimmed; a blank one is refused. */
export function requireReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) {
    throw new StudioUnprocessableError("reason is required");
  }
  return trimmed;
}

export function awaitOperator(title: string, reason: string, edit: StudioEdit): StudioEditWidget {
  return {
    widget: STUDIO_EDIT_WIDGET,
    await_operator: true,
    status: "awaiting_operator",
    title,
    reason,
    edit,
    hint: "Nothing is written yet. The operator applies or declines this edit; their reply says which.",
  };
}
