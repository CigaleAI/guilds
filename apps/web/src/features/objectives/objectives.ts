import type { Guild } from "../../api/types/guilds";
import type {
  Objective,
  ObjectiveActivity,
  ObjectiveBriefEntry,
  ObjectiveFieldChange,
  ObjectiveLimits,
  ObjectiveListFilter,
  ObjectiveState,
  ObjectiveWaitingOn,
  ObjectiveWriter,
} from "../../api/types/objectives";
import type { OperatorRequest } from "../../api/types/requests";

/** The states of an objective, in the order a list of them reads: the active ones, then the closed. */
export const objectiveStates = [
  "open",
  "blocked",
  "in_review",
  "done",
  "cancelled",
] as const satisfies readonly ObjectiveState[];

/** The states in which work on an objective goes on. */
export const activeStates: readonly ObjectiveState[] = ["open", "blocked", "in_review"];

export const stateLabel: Record<ObjectiveState, string> = {
  open: "Open",
  blocked: "Blocked",
  in_review: "In review",
  done: "Done",
  cancelled: "Cancelled",
};

/** The fill a state's tag takes. */
export const stateTone = {
  open: "signal",
  blocked: "ochre",
  in_review: "plum",
  done: "tide",
  cancelled: "well",
} as const satisfies Record<ObjectiveState, string>;

/** The filters of the Objectives tab, in the order it offers them. */
export const listFilters = [
  "active",
  "closed",
  "all",
  ...objectiveStates,
] as const satisfies readonly ObjectiveListFilter[];

export const filterLabel: Record<ObjectiveListFilter, string> = {
  active: "Active",
  closed: "Closed",
  all: "All",
  ...stateLabel,
};

/** The filter an address names; the active objectives when it names none it knows. */
export function listFilterOf(value: string | undefined): ObjectiveListFilter {
  return listFilters.find((filter) => filter === value) ?? "active";
}

/** Whether work on the objective goes on. */
export function isActive(objective: Pick<Objective, "state">): boolean {
  return activeStates.includes(objective.state);
}

/** The agent in charge by name, marked when it was deleted. */
export function agentInCharge(objective: Pick<Objective, "agent">): string {
  return objective.agent.id === null ? `${objective.agent.name} (deleted)` : objective.agent.name;
}

/** The operator the work is for by name, marked when they left the guild's roster; null when there is none. */
export function operatorName(objective: Pick<Objective, "operator">): string | null {
  const { operator } = objective;
  if (operator === null) return null;
  return operator.on_roster ? operator.name : `${operator.name} (left the guild)`;
}

/**
 * What a blocked objective waits on, in a few words: the operator a request asks when the guild's
 * loaded requests hold it, the agent, marked when it was deleted, or the line that was written.
 */
export function waitingLabel(
  waiting: ObjectiveWaitingOn,
  requests: ReadonlyMap<string, OperatorRequest>,
): string {
  if (waiting.kind === "other") return waiting.text;
  if (waiting.kind === "agent") {
    return waiting.agent_id === null ? `${waiting.agent_name} (deleted)` : waiting.agent_name;
  }
  const request = waiting.request_id === null ? undefined : requests.get(waiting.request_id);
  return request ? `${request.recipient_name}'s answer to ${request.agent_name}` : "a request";
}

/** The operator a new objective is for unless changed: its creator when they operate the guild, else nobody. */
export function defaultOperatorId(guild: Pick<Guild, "operators">, userId: string): string | null {
  return guild.operators.some((operator) => operator.user_id === userId) ? userId : null;
}

const encoder = new TextEncoder();

/** The size of a text as an objective's limits count it: its UTF-8 bytes. */
export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/** A size against its limit, in the limit's unit: `30.1 of 32 KB`, or `45 of 120 bytes` under 1 KB. */
export function sizeAgainstLimit(bytes: number, limit: number): string {
  if (limit < 1024) return `${bytes} of ${limit} bytes`;
  const kilobytes = (size: number) => String(Math.ceil((size / 1024) * 10) / 10);
  return `${kilobytes(bytes)} of ${kilobytes(limit)} KB`;
}

/** The size of a brief against its limits: its bytes, and its entries. */
export function briefSize(
  brief: readonly Pick<ObjectiveBriefEntry, "text">[],
  limits: Pick<ObjectiveLimits, "brief_bytes" | "brief_entries">,
): string {
  const bytes = brief.reduce((sum, entry) => sum + byteLength(entry.text), 0);
  return `${sizeAgainstLimit(bytes, limits.brief_bytes)} in ${brief.length} of ${limits.brief_entries} entries`;
}

/** The host a link leads to, shown beside its label; the URL itself when it names none. */
export function linkHost(url: string): string {
  return URL.canParse(url) ? new URL(url).host : url;
}

/** Whether an agent or an operator wrote something, as a word. */
export function writerKind(writer: Pick<ObjectiveWriter, "type">): "Agent" | "Operator" {
  return writer.type === "agent" ? "Agent" : "Operator";
}

/** Whether the entry's text was changed by another than its writer, or by its writer later. */
export function wasChanged(entry: ObjectiveBriefEntry): boolean {
  return (
    entry.updated_at !== entry.created_at ||
    entry.updated_by.id !== entry.created_by.id ||
    entry.updated_by.type !== entry.created_by.type
  );
}

/** The fields an `updated` entry records, as the page names them. */
const fieldLabel: ReadonlyMap<string, string> = new Map([
  ["title", "Title"],
  ["summary", "Summary"],
  ["state", "State"],
  ["waiting_on", "Waits on"],
  ["agent", "Agent in charge"],
  ["operator", "Operator"],
  ["link", "Link"],
]);

/** A value an `updated` entry records, as the page shows it: a state by its label, and "none" for no value. */
function changedValue(change: Pick<ObjectiveFieldChange, "field">, value: string | null): string {
  if (value === null) return "none";
  const state = change.field === "state" ? objectiveStates.find((known) => known === value) : undefined;
  return state ? stateLabel[state] : value;
}

const briefAction = { add: "Added", edit: "Changed", remove: "Removed" } as const;

/** What an activity entry changed, one line per change; none for a note, whose reason is its line. */
export function activityLines(activity: Pick<ObjectiveActivity, "values">): string[] {
  const { values } = activity;
  if (values.kind === "created") return ["Opened the objective"];
  if (values.kind === "brief_changed") return [`${briefAction[values.action]} a brief entry`];
  if (values.kind === "spec_changed") {
    return [`Saved the spec as v${values.version}`];
  }
  if (values.kind === "wait_ended") {
    return [`The request it waited on was ${values.outcome}; back to ${stateLabel[values.state]}`];
  }
  if (values.kind === "updated") {
    return values.changes.map(
      (change) =>
        `${fieldLabel.get(change.field) ?? change.field}: ${changedValue(change, change.before)} → ${changedValue(change, change.after)}`,
    );
  }
  return [];
}
