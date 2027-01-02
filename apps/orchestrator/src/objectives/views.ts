// An objective and its parts as the API sends them.
import type { ObjectiveActivityRow, ObjectiveRunRow, RunObjectiveRow } from "../db/objective-activity.js";
import type { ObjectiveBriefEntryRow, ObjectiveRow, ObjectiveSpecRevisionRow, ObjectiveWriter } from "../db/objectives.js";
import type { GroupMessageRow } from "../db/group-chat.js";
import type { ObjectiveActivityValues, ObjectiveLink } from "../db/schema/index.js";
import { groupMessageItem, iso, isoOrNull, type GroupMessageView } from "../db/views.js";
import { OBJECTIVE_LIMITS, byteLength } from "./limits.js";

/** Who wrote a part of an objective: an agent or a user, by id and by the name they had then. */
export type WriterView = ObjectiveWriter;

/**
 * What a blocked objective waits on. A request's id is null once the request is deleted, and an
 * agent's once the agent is: the objective then shows the agent's name as deleted.
 */
export type WaitingOnView =
  | { kind: "request"; request_id: string | null }
  | { kind: "agent"; agent_id: string | null; agent_name: string }
  | { kind: "other"; text: string };

/** An objective as a list of them shows it. */
export type ObjectiveView = Pick<
  ObjectiveRow,
  "id" | "guild_id" | "title" | "summary" | "state" | "state_before_blocked" | "spec_version"
> & {
  waiting_on: WaitingOnView | null;
  /** The agent in charge; its id is null once it is deleted, and the name stays. */
  agent: { id: string | null; name: string };
  /** The operator the work is for, with whether they are still on the guild's roster; null when there is none. */
  operator: { user_id: string | null; name: string; on_roster: boolean } | null;
  links: ObjectiveLink[];
  /** The size of the spec, in UTF-8 bytes. */
  spec_bytes: number;
  created_by: WriterView;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
};

function waitingOn(objective: ObjectiveRow): WaitingOnView | null {
  if (objective.waiting_kind === "request") {
    return { kind: "request", request_id: objective.waiting_request_id };
  }
  if (objective.waiting_kind === "agent") {
    return { kind: "agent", agent_id: objective.waiting_agent_id, agent_name: objective.waiting_agent_name ?? "" };
  }
  return objective.waiting_kind === "other" ? { kind: "other", text: objective.waiting_text ?? "" } : null;
}

export function objectiveItem(objective: ObjectiveRow): ObjectiveView {
  return {
    id: objective.id,
    guild_id: objective.guild_id,
    title: objective.title,
    summary: objective.summary,
    state: objective.state,
    state_before_blocked: objective.state_before_blocked,
    waiting_on: waitingOn(objective),
    agent: { id: objective.agent_id, name: objective.agent_name },
    operator:
      objective.operator_name === null
        ? null
        : { user_id: objective.operator_user_id, name: objective.operator_name, on_roster: objective.operator_on_roster },
    links: objective.links,
    spec_version: objective.spec_version,
    spec_bytes: byteLength(objective.spec_text),
    created_by: { type: objective.created_by_type, id: objective.created_by_id, name: objective.created_by_name },
    created_at: iso(objective.created_at),
    updated_at: iso(objective.updated_at),
    closed_at: isoOrNull(objective.closed_at),
  };
}

/** A brief entry: its text, who wrote it, who changed it last, and the message it cites while that message is in the chat. */
export type BriefEntryView = Pick<ObjectiveBriefEntryRow, "id" | "position" | "text" | "source_guild_seq" | "source_in_chat"> & {
  created_by: WriterView;
  updated_by: WriterView;
  created_at: string;
  updated_at: string;
};

export function briefEntryItem(entry: ObjectiveBriefEntryRow): BriefEntryView {
  return {
    id: entry.id,
    position: entry.position,
    text: entry.text,
    source_guild_seq: entry.source_guild_seq,
    source_in_chat: entry.source_in_chat,
    created_by: { type: entry.created_by_type, id: entry.created_by_id, name: entry.created_by_name },
    updated_by: { type: entry.updated_by_type, id: entry.updated_by_id, name: entry.updated_by_name },
    created_at: iso(entry.created_at),
    updated_at: iso(entry.updated_at),
  };
}

/** A version of the spec that was replaced: its text, when it was replaced, and by whom. */
export type SpecRevisionView = Pick<ObjectiveSpecRevisionRow, "version"> & {
  content: string;
  replaced_at: string;
  replaced_by: WriterView;
};

export function specRevisionItem(revision: ObjectiveSpecRevisionRow): SpecRevisionView {
  return {
    version: revision.version,
    content: revision.content_text,
    replaced_at: iso(revision.replaced_at),
    replaced_by: { type: revision.replaced_by_type, id: revision.replaced_by_id, name: revision.replaced_by_name },
  };
}

/** The limits of an objective's parts, in UTF-8 bytes and in counts, as a page shows each part against its limit. */
export type ObjectiveLimitsView = {
  title_bytes: number;
  summary_bytes: number;
  brief_entries: number;
  brief_entry_bytes: number;
  brief_bytes: number;
  spec_bytes: number;
  spec_revisions: number;
  links: number;
  link_label_bytes: number;
  link_url_bytes: number;
  reason_bytes: number;
  waiting_text_bytes: number;
};

export const OBJECTIVE_LIMITS_VIEW: ObjectiveLimitsView = {
  title_bytes: OBJECTIVE_LIMITS.titleBytes,
  summary_bytes: OBJECTIVE_LIMITS.summaryBytes,
  brief_entries: OBJECTIVE_LIMITS.briefEntries,
  brief_entry_bytes: OBJECTIVE_LIMITS.briefEntryBytes,
  brief_bytes: OBJECTIVE_LIMITS.briefBytes,
  spec_bytes: OBJECTIVE_LIMITS.specBytes,
  spec_revisions: OBJECTIVE_LIMITS.specRevisions,
  links: OBJECTIVE_LIMITS.links,
  link_label_bytes: OBJECTIVE_LIMITS.linkLabelBytes,
  link_url_bytes: OBJECTIVE_LIMITS.linkUrlBytes,
  reason_bytes: OBJECTIVE_LIMITS.reasonBytes,
  waiting_text_bytes: OBJECTIVE_LIMITS.waitingTextBytes,
};

/** An objective whole: with its spec, its brief, the versions of its spec that were replaced, newest first, and the limits of its parts. */
export type ObjectiveDetailView = ObjectiveView & {
  spec: string;
  brief: BriefEntryView[];
  revisions: SpecRevisionView[];
  limits: ObjectiveLimitsView;
};

/** The rows an objective is shown whole from. */
export type ObjectiveDetailRows = {
  objective: ObjectiveRow;
  brief: readonly ObjectiveBriefEntryRow[];
  revisions: readonly ObjectiveSpecRevisionRow[];
};

export function objectiveDetail(rows: ObjectiveDetailRows): ObjectiveDetailView {
  return {
    ...objectiveItem(rows.objective),
    spec: rows.objective.spec_text,
    brief: rows.brief.map(briefEntryItem),
    revisions: rows.revisions.map(specRevisionItem),
    limits: OBJECTIVE_LIMITS_VIEW,
  };
}

/**
 * An activity entry: what changed, typed by its kind, the reason given, who made the change, the
 * run and the tool call that made it when a run did, and the message it cites while that message
 * is in the chat.
 */
export type ObjectiveActivityView = Pick<
  ObjectiveActivityRow,
  "id" | "kind" | "reason" | "run_id" | "tool_call_id" | "source_guild_seq" | "source_in_chat"
> & {
  values: ObjectiveActivityValues;
  actor: { type: ObjectiveActivityRow["actor_type"]; id: string | null; name: string };
  created_at: string;
};

export function activityItem(entry: ObjectiveActivityRow): ObjectiveActivityView {
  return {
    id: entry.id,
    kind: entry.kind,
    values: entry.values,
    reason: entry.reason,
    actor: { type: entry.actor_type, id: entry.actor_id, name: entry.actor_name },
    run_id: entry.run_id,
    tool_call_id: entry.tool_call_id,
    source_guild_seq: entry.source_guild_seq,
    source_in_chat: entry.source_in_chat,
    created_at: iso(entry.created_at),
  };
}

/** One row of an objective's timeline: an activity entry, or a message of the chat linked to the objective. */
export type TimelineRowView =
  | { kind: "activity"; created_at: string; activity: ObjectiveActivityView }
  | { kind: "message"; created_at: string; message: GroupMessageView };

/** A page of an objective's timeline, newest first; `next_before` reads the page after it, null on the last. */
export type TimelineView = { rows: TimelineRowView[]; next_before: string | null };

export function timelineActivity(entry: ObjectiveActivityRow): TimelineRowView {
  return { kind: "activity", created_at: iso(entry.created_at), activity: activityItem(entry) };
}

export function timelineMessage(message: GroupMessageRow): TimelineRowView {
  return { kind: "message", created_at: iso(message.created_at), message: groupMessageItem(message) };
}

/** A run linked to an objective: its agent, its kind, its status, and what it cost in US dollars. */
export type ObjectiveRunView = Pick<ObjectiveRunRow, "run_id" | "agent_id" | "agent_name" | "kind" | "status" | "cost_usd"> & {
  created_at: string;
  linked_at: string;
};

export function objectiveRunItem(run: ObjectiveRunRow): ObjectiveRunView {
  return {
    run_id: run.run_id,
    agent_id: run.agent_id,
    agent_name: run.agent_name,
    kind: run.kind,
    status: run.status,
    cost_usd: run.cost_usd,
    created_at: iso(run.created_at),
    linked_at: iso(run.linked_at),
  };
}

/** An objective as a run linked to it names it. */
export type RunObjectiveView = RunObjectiveRow;
