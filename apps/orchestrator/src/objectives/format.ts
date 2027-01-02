// What the objective tools answer with: an objective, a list of them, and a write, as text an agent reads.
import type { NewObjectiveActivity, ObjectiveActivityRow } from "../db/objective-activity.js";
import type { ObjectiveBriefEntryRow, ObjectiveRow } from "../db/objectives.js";
import type { ObjectiveActivityValues, ObjectiveFieldChange } from "../db/schema/index.js";
import { iso } from "../db/views.js";
import { describeWaiting } from "./changes.js";
import { OBJECTIVE_LIMITS, byteLength, countAgainstLimit, sizeAgainstLimit } from "./limits.js";

/** The most characters of a changed value an activity entry shows a tool. */
const ACTIVITY_VALUE_MAX = 200;

/** A value an objective may not hold, as a result names its absence. */
const NONE = "(none)";

function shown(value: string | null): string {
  return value ?? NONE;
}

function clipped(value: string | null): string {
  const text = shown(value);
  return text.length > ACTIVITY_VALUE_MAX ? `${text.slice(0, ACTIVITY_VALUE_MAX)}…` : text;
}

function change(item: ObjectiveFieldChange, show: (value: string | null) => string): string {
  return `${item.field}: ${show(item.before)} → ${show(item.after)}`;
}

/** The agent in charge, or the name of the one that was deleted. */
export function inChargeLine(objective: Pick<ObjectiveRow, "agent_id" | "agent_name">): string {
  return objective.agent_id === null ? `${objective.agent_name} (deleted)` : objective.agent_name;
}

/** The operator, marked when they left the guild's roster; null when the objective has none. */
function operator(objective: Pick<ObjectiveRow, "operator_name" | "operator_on_roster">): string | null {
  if (objective.operator_name === null) {
    return null;
  }
  return objective.operator_on_roster ? objective.operator_name : `${objective.operator_name} (left the guild's roster)`;
}

/** What the objective waits on, with the agent marked when it was deleted; null when it waits on nothing. */
export function waitingLine(
  objective: Pick<ObjectiveRow, "waiting_kind" | "waiting_request_id" | "waiting_agent_id" | "waiting_agent_name" | "waiting_text">,
): string | null {
  const waiting = describeWaiting(objective);
  return objective.waiting_kind === "agent" && objective.waiting_agent_id === null ? `${waiting ?? ""} (deleted)` : waiting;
}

/** An objective as a list of them holds it. */
export type ListedObjective = {
  id: string;
  title: string;
  summary: string;
  state: string;
  waiting_on: string | null;
  in_charge: string;
  operator: string | null;
  updated_at: string;
};

export function listedObjective(objective: ObjectiveRow): ListedObjective {
  return {
    id: objective.id,
    title: objective.title,
    summary: objective.summary,
    state: objective.state,
    waiting_on: waitingLine(objective),
    in_charge: inChargeLine(objective),
    operator: operator(objective),
    updated_at: iso(objective.updated_at),
  };
}

/** A page of the guild's objectives, as JSON; `next_before` reads the page after it, null on the last. */
export function formatObjectiveList(objectives: readonly ObjectiveRow[], nextBefore: string | null): string {
  return JSON.stringify({ objectives: objectives.map(listedObjective), next_before: nextBefore }, null, 1);
}

/** What one activity entry changed, in one line; the text of a brief entry is left to the app. */
function activityChange(values: ObjectiveActivityValues): string {
  if (values.kind === "created") {
    return `title: ${clipped(values.title)}`;
  }
  if (values.kind === "brief_changed") {
    return `brief entry ${values.entry_id}: ${values.action}`;
  }
  if (values.kind === "spec_changed") {
    return `spec version: ${values.version}`;
  }
  if (values.kind === "updated") {
    return values.changes.map((item) => change(item, clipped)).join("; ");
  }
  if (values.kind === "wait_ended") {
    return `request ${values.request_id} ${values.outcome}; state: blocked → ${values.state}`;
  }
  return "";
}

/** One activity entry as a tool returns it: its kind, who, when, the reason, and what changed. */
export function formatActivityEntry(entry: ObjectiveActivityRow): string {
  const head = `- ${iso(entry.created_at)} ${entry.kind} by ${entry.actor_type} ${entry.actor_name}`;
  const source = entry.source_guild_seq === null ? "" : ` (source: message seq ${entry.source_guild_seq})`;
  const changed = activityChange(entry.values);
  return [
    `${head}${source}`,
    ...(changed ? [`  changed: ${changed}`] : []),
    ...(entry.reason ? [`  reason: ${entry.reason}`] : []),
  ].join("\n");
}

function writer(type: string, name: string): string {
  return `${type} ${name}`;
}

function briefEntry(entry: ObjectiveBriefEntryRow): string {
  const changedBy =
    entry.updated_at === entry.created_at
      ? ""
      : `, changed last by ${writer(entry.updated_by_type, entry.updated_by_name)} at ${iso(entry.updated_at)}`;
  const source = entry.source_guild_seq === null ? "" : `, source: message seq ${entry.source_guild_seq}`;
  return `- entry ${entry.id} by ${writer(entry.created_by_type, entry.created_by_name)} at ${iso(entry.created_at)}${changedBy}${source}\n${entry.text}`;
}

/** The size of a brief against its limits. */
export function briefSize(bytes: number, entries: number): string {
  return `${sizeAgainstLimit("brief", bytes, OBJECTIVE_LIMITS.briefBytes)} in ${entries} of ${OBJECTIVE_LIMITS.briefEntries} entries`;
}

/** An objective with its brief and a page of its activity, as `objective_get` reads it. */
export type ObjectiveReading = {
  objective: ObjectiveRow;
  brief: readonly ObjectiveBriefEntryRow[];
  activity: readonly ObjectiveActivityRow[];
  /** The cursor that reads the activity before this page; null when the page holds the oldest entry. */
  activityBefore: string | null;
};

function header(objective: ObjectiveRow): string[] {
  const returnsTo = objective.state_before_blocked === null ? "" : ` (returns to ${objective.state_before_blocked})`;
  const closed = objective.closed_at === null ? [] : [`closed: ${iso(objective.closed_at)}`];
  return [
    `objective ${objective.id}`,
    `title: ${objective.title}`,
    `summary: ${objective.summary}`,
    `state: ${objective.state}${returnsTo}`,
    `waiting on: ${shown(waitingLine(objective))}`,
    `in charge: ${inChargeLine(objective)}`,
    `operator: ${shown(operator(objective))}`,
    `opened: ${iso(objective.created_at)} by ${writer(objective.created_by_type, objective.created_by_name)}`,
    `updated: ${iso(objective.updated_at)}`,
    ...closed,
  ];
}

/**
 * The whole objective as text: its fields, its links, its brief, a page of its activity newest
 * first, and last its spec, as written from the line after its heading to the end of the text.
 */
export function formatObjective(reading: ObjectiveReading): string {
  const { objective, brief, activity, activityBefore } = reading;
  const bytes = brief.reduce((total, entry) => total + byteLength(entry.text), 0);
  const older = activityBefore === null ? [] : [`older activity: call objective_get with activity_before=${activityBefore}`];
  return [
    ...header(objective),
    "",
    `${countAgainstLimit("links", objective.links.length, OBJECTIVE_LIMITS.links)}`,
    ...objective.links.map((link) => `- ${link.label} ${link.url}`),
    "",
    briefSize(bytes, brief.length),
    ...brief.map(briefEntry),
    "",
    "activity, newest first",
    ...activity.map(formatActivityEntry),
    ...older,
    "",
    `spec version: ${objective.spec_version}`,
    `${sizeAgainstLimit("spec", byteLength(objective.spec_text), OBJECTIVE_LIMITS.specBytes)}, as written from the next line to the end`,
    objective.spec_text,
  ].join("\n");
}

/** What an accepted write changed, each value before and after, as its activity entry holds it. */
function writtenChange(values: ObjectiveActivityValues): string[] {
  if (values.kind === "updated") {
    return values.changes.map((item) => change(item, shown));
  }
  if (values.kind === "spec_changed") {
    return [`spec version: ${values.version - 1} → ${values.version}`];
  }
  if (values.kind === "brief_changed") {
    const did = { add: "added", edit: "changed", remove: "removed" }[values.action];
    return [`brief entry ${values.entry_id}: ${did}`];
  }
  return values.kind === "note" ? ["note added"] : [];
}

/**
 * What a write to the objective answers with: what it changed, each value before and after, then
 * the size of each part it changed against its limit. A write that changed nothing says so.
 */
export function formatWrite(objective: ObjectiveRow, entry: Pick<NewObjectiveActivity, "values"> | null, sizes: readonly string[]): string {
  if (entry === null) {
    return `objective ${objective.id}: nothing changed, it already holds what was written`;
  }
  return [`objective ${objective.id}`, ...writtenChange(entry.values), ...sizes].join("\n");
}

/** What opening an objective answers with: its id, and the size of each part against its limit. */
export function formatCreated(objective: ObjectiveRow, brief: string | null): string {
  return [
    `created objective id=${objective.id}`,
    sizeAgainstLimit("title", byteLength(objective.title), OBJECTIVE_LIMITS.titleBytes),
    sizeAgainstLimit("summary", byteLength(objective.summary), OBJECTIVE_LIMITS.summaryBytes),
    briefSize(byteLength(brief ?? ""), brief === null ? 0 : 1),
    sizeAgainstLimit("spec", byteLength(objective.spec_text), OBJECTIVE_LIMITS.specBytes),
    `spec version: ${objective.spec_version}`,
  ].join("\n");
}
