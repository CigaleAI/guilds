import type { GroupMessage } from "./chat";
import type { Run } from "./runs";

/**
 * Shapes of the orchestrator's JSON API for a guild's objectives, as the app reads them. Timestamps
 * are ISO-8601 in UTC; sizes are UTF-8 bytes.
 */

/** Where an objective stands: the first three are active, the last two closed. */
export type ObjectiveState = "open" | "blocked" | "in_review" | "done" | "cancelled";

/** Who wrote a part of an objective: an agent or a user, by id and by the name they had then. */
export type ObjectiveWriter = { type: "agent" | "user"; id: string; name: string };

/** A place an objective's work lives. */
export type ObjectiveLink = { label: string; url: string };

/**
 * What a blocked objective waits on. A request's id is null once the request is deleted, and an
 * agent's once the agent is: the objective then shows the agent's name as deleted.
 */
export type ObjectiveWaitingOn =
  | { kind: "request"; request_id: string | null }
  | { kind: "agent"; agent_id: string | null; agent_name: string }
  | { kind: "other"; text: string };

/** An objective as a list of them shows it. */
export type Objective = {
  id: string;
  guild_id: string;
  title: string;
  summary: string;
  state: ObjectiveState;
  /** The state a blocked objective returns to; null unless it is blocked. */
  state_before_blocked: "open" | "in_review" | null;
  waiting_on: ObjectiveWaitingOn | null;
  /** The agent in charge; its id is null once it is deleted, and the name stays. */
  agent: { id: string | null; name: string };
  /** The operator the work is for, with whether they are still on the guild's roster; null when there is none. */
  operator: { user_id: string | null; name: string; on_roster: boolean } | null;
  links: ObjectiveLink[];
  spec_version: number;
  spec_bytes: number;
  created_by: ObjectiveWriter;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
};

/** A brief entry: its text, who wrote it, who changed it last, and the chat message it cites. */
export type ObjectiveBriefEntry = {
  id: string;
  position: number;
  text: string;
  /** The `seq` of the chat message the entry cites; null when it cites none. */
  source_guild_seq: number | null;
  /** Whether that message is still in the chat; false once the chat was cleared. */
  source_in_chat: boolean;
  created_by: ObjectiveWriter;
  updated_by: ObjectiveWriter;
  created_at: string;
  updated_at: string;
};

/** A version of the spec that was replaced. */
export type ObjectiveSpecRevision = {
  version: number;
  content: string;
  replaced_at: string;
  replaced_by: ObjectiveWriter;
};

/** The limits of an objective's parts, in bytes and in counts. */
export type ObjectiveLimits = {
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

/** An objective whole: with its spec, its brief, the replaced versions of its spec, newest first, and its limits. */
export type ObjectiveDetail = Objective & {
  spec: string;
  brief: ObjectiveBriefEntry[];
  revisions: ObjectiveSpecRevision[];
  limits: ObjectiveLimits;
};

/** One field an `updated` entry records; null for a value that was not set. */
export type ObjectiveFieldChange = { field: string; before: string | null; after: string | null };

/** What an activity entry records of its change, by the entry's kind. */
export type ObjectiveActivityValues =
  | { kind: "created"; title: string; summary: string }
  | { kind: "brief_changed"; action: "add" | "edit" | "remove"; entry_id: string; before: string | null; after: string | null }
  | { kind: "spec_changed"; version: number; bytes: number }
  | { kind: "updated"; changes: ObjectiveFieldChange[] }
  | { kind: "wait_ended"; request_id: string; outcome: "answered" | "withdrawn"; state: "open" | "in_review" }
  | { kind: "note" };

/** One change to an objective: what changed, why, who made it, and the run and the message behind it. */
export type ObjectiveActivity = {
  id: string;
  kind: ObjectiveActivityValues["kind"];
  values: ObjectiveActivityValues;
  reason: string;
  /** Who made the change; `platform` ends a wait on no one's behalf, with a null id. */
  actor: { type: "agent" | "user" | "platform"; id: string | null; name: string };
  run_id: string | null;
  tool_call_id: string | null;
  source_guild_seq: number | null;
  source_in_chat: boolean;
  created_at: string;
};

/** One row of an objective's timeline: an activity entry, or a chat message linked to the objective. */
export type ObjectiveTimelineRow =
  | { kind: "activity"; created_at: string; activity: ObjectiveActivity }
  | { kind: "message"; created_at: string; message: GroupMessage };

/** A page of an objective's timeline, newest first; `next_before` reads the page after it, null on the last. */
export type ObjectiveTimeline = { rows: ObjectiveTimelineRow[]; next_before: string | null };

/** The rows a timeline shows. */
export type ObjectiveTimelineFilter = "all" | "changes" | "messages";

/** A page of a guild's objectives, the cursor of the page after it, and how many of the guild's objectives are active. */
export type ObjectiveList = { objectives: Objective[]; next_before: string | null; active_count: number };

/** A run linked to an objective, with what it cost in US dollars. */
export type ObjectiveRun = {
  run_id: string;
  agent_id: string;
  agent_name: string;
  kind: Run["kind"];
  status: Run["status"];
  cost_usd: number;
  created_at: string;
  linked_at: string;
};

/** An objective as a run linked to it names it. */
export type RunObjective = Pick<Objective, "id" | "guild_id" | "title" | "state">;

/** A new objective, as **New objective** sends it. */
export type ObjectiveInput = {
  title: string;
  summary: string;
  brief: string;
  agent_id: string;
  operator_user_id?: string | null;
};

/** A new objective with the message that posted its brief to the guild's chat. */
export type OpenedObjective = { objective: ObjectiveDetail; message: GroupMessage };

/** What a blocked objective is set to wait on: exactly one of the three. */
export type ObjectiveWaitingOnInput = { request_id: string } | { agent_id: string } | { text: string };

/** A change to an objective's header; what is left out stays, and a null operator clears them. */
export type ObjectiveChange = {
  title?: string;
  summary?: string;
  state?: ObjectiveState;
  waiting_on?: ObjectiveWaitingOnInput;
  agent_id?: string;
  operator_user_id?: string | null;
  add_links?: ObjectiveLink[];
  remove_links?: string[];
  reason?: string;
};

/** An objective, by its guild and its id. */
export type ObjectiveKey = Pick<Objective, "id" | "guild_id">;

/** The objectives a list keeps: the active ones, the closed ones, all of them, or those of one state. */
export type ObjectiveListFilter = "active" | "closed" | "all" | ObjectiveState;

/** The whole spec, and the version it was made from. */
export type ObjectiveSpecInput = { content: string; expected_version: number };

/** A new brief entry, and the chat message it cites when it cites one. */
export type NewBriefEntry = { text: string; source_guild_seq?: number };

/** A brief entry, by its objective and its id. */
export type BriefEntryKey = { objective: ObjectiveKey; id: string };

/** The new text of a brief entry. */
export type BriefEntryText = { entry: BriefEntryKey; text: string };

/** What `guild.objectives.changed` carries: the objective that changed, or none when any of the guild's may have. */
export type ObjectivesChanged = { objective_id?: string };
