import { numberOrNull } from "../lib/numbers.js";
import { formatColumnTimestamp } from "./codecs.js";
import type { GroupMessageRow } from "./group-chat.js";
import type { OperatorRequestRow } from "./operator-requests.js";
import type { MessageRow, RunRow, RunSummaryRow } from "./runs.js";
import type { RunConfigSnapshot, RunMetadata, RunTurnChange } from "./schema/index.js";

export function iso(value: string | Date): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value.includes("T")) {
    return value;
  }
  return formatColumnTimestamp(value);
}

/** The ISO form of a nullable timestamp column; null when the column is empty. */
export function isoOrNull(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return iso(value);
}

/**
 * A run message as the API and the live stream send it, with the cost stored beside it: a model
 * reply's, or a tool result's spend such as a `browse` call's; null when it records none.
 */
export type MessageView = Pick<MessageRow, "id" | "seq" | "payload" | "metadata"> & {
  created_at: string;
  cost_usd: number | null;
};

export function messageItem(
  row: Pick<MessageRow, "id" | "seq" | "payload" | "metadata" | "created_at" | "cost_usd">,
): MessageView {
  return {
    id: row.id,
    seq: row.seq,
    payload: row.payload,
    metadata: row.metadata,
    created_at: iso(row.created_at),
    cost_usd: numberOrNull(row.cost_usd),
  };
}

/** A run as the API's summary list sends it: without its config snapshot, and whether it is generating. */
export type RunSummaryView = Pick<
  RunSummaryRow,
  | "id"
  | "agent_id"
  | "status"
  | "errors"
  | "system_prompt_hash"
  | "agent_prompt_hash"
  | "memory_prompt_hash"
  | "kind"
  | "group_chat_through_seq"
  | "instance_id"
  | "instance_ordinal"
> & {
  generating: boolean;
  created_at: string;
  updated_at: string;
  schedule_id?: string;
  instruction_hash?: string | null;
  turn_changes?: RunTurnChange[];
};

/** A run as the API sends it: its summary, and its config snapshot without the scripts it carries. */
export type RunView = RunSummaryView & { config_snapshot: PublicRunConfigSnapshot };

/** A run's config snapshot as the API sends it: without the scripts it pins. */
export type PublicRunConfigSnapshot = Omit<RunConfigSnapshot, "scripts">;

function publicConfigSnapshot(snapshot: RunConfigSnapshot): PublicRunConfigSnapshot {
  const { scripts: _scripts, ...rest } = snapshot;
  return rest;
}

export function runSummaryItem(row: RunSummaryRow, generating: boolean): RunSummaryView {
  return {
    id: row.id,
    agent_id: row.agent_id,
    status: row.status,
    errors: row.errors,
    generating,
    system_prompt_hash: row.system_prompt_hash,
    agent_prompt_hash: row.agent_prompt_hash,
    memory_prompt_hash: row.memory_prompt_hash,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    kind: row.kind,
    group_chat_through_seq: row.group_chat_through_seq,
    instance_id: row.instance_id,
    instance_ordinal: row.instance_ordinal,
    ...scheduleFields(row.schedule_id, row.metadata),
    ...turnChangeFields(row.metadata),
  };
}

export function runItem(row: RunRow, generating: boolean): RunView {
  const { id, agent_id, status, ...rest } = runSummaryItem(row, generating);
  return { id, agent_id, status, config_snapshot: publicConfigSnapshot(row.config_snapshot), ...rest };
}

// A subscription agent's run carries what each of its turns changed. Other runs omit the key.
function turnChangeFields(metadata: RunMetadata): Pick<RunSummaryView, "turn_changes"> {
  const turnChanges = metadata.turn_changes;
  return turnChanges ? { turn_changes: turnChanges } : {};
}

// Schedule runs carry the routine that woke them and the hash of the
// instruction it fired with. Other kinds omit both keys.
function scheduleFields(scheduleId: string | null, metadata: RunMetadata): Pick<RunSummaryView, "schedule_id" | "instruction_hash"> {
  if (!scheduleId) {
    return {};
  }
  return { schedule_id: scheduleId, instruction_hash: metadata.instruction_hash ?? null };
}

/** A group chat message as the API and the live stream send it. */
export type GroupMessageView = Pick<
  GroupMessageRow,
  | "id"
  | "seq"
  | "author_type"
  | "author_name"
  | "author_agent_id"
  | "author_user_id"
  | "source_run_id"
  | "content"
  | "reply_to_seq"
  | "request_id"
  | "answer_to_request_id"
  | "objective_id"
> & {
  tagged: string[];
  tagged_agent_ids: string[];
  tagged_user_ids: string[];
  created_at: string;
};

export function groupMessageItem(row: GroupMessageRow): GroupMessageView {
  return {
    id: row.id,
    seq: row.seq,
    author_type: row.author_type,
    author_name: row.author_name,
    author_agent_id: row.author_agent_id,
    author_user_id: row.author_user_id,
    source_run_id: row.source_run_id,
    content: row.content,
    reply_to_seq: row.reply_to_seq,
    request_id: row.request_id,
    answer_to_request_id: row.answer_to_request_id,
    objective_id: row.objective_id,
    tagged: row.tagged_names,
    tagged_agent_ids: row.tagged_agent_ids,
    tagged_user_ids: row.tagged_user_ids,
    created_at: iso(row.created_at),
  };
}

/** An operator request as the API and the guild's stream send it. */
export type OperatorRequestView = Pick<
  OperatorRequestRow,
  | "id"
  | "guild_id"
  | "state"
  | "agent_id"
  | "agent_name"
  | "recipient_user_id"
  | "recipient_name"
  | "needs_assignment"
  | "question"
  | "question_seq"
  | "question_in_chat"
  | "answer"
  | "answer_seq"
  | "closed_by_user_id"
  | "closed_by_name"
  | "objective_id"
  | "objective_title"
> & {
  created_at: string;
  closed_at: string | null;
};

export function operatorRequestItem(row: OperatorRequestRow): OperatorRequestView {
  return {
    id: row.id,
    guild_id: row.guild_id,
    state: row.state,
    agent_id: row.agent_id,
    agent_name: row.agent_name,
    recipient_user_id: row.recipient_user_id,
    recipient_name: row.recipient_name,
    needs_assignment: row.needs_assignment,
    question: row.question,
    question_seq: row.question_seq,
    question_in_chat: row.question_in_chat,
    answer: row.answer,
    answer_seq: row.answer_seq,
    closed_by_user_id: row.closed_by_user_id,
    closed_by_name: row.closed_by_name,
    objective_id: row.objective_id,
    objective_title: row.objective_title,
    created_at: iso(row.created_at),
    closed_at: isoOrNull(row.closed_at),
  };
}
