import type { AgentBrief } from "./agents";
import type { InboxIssue } from "./issues";
import type { InboxRequest } from "./requests";

/**
 * Shapes of the orchestrator's JSON API for the group chat and the inbox, as the app reads them.
 * Timestamps are ISO-8601 in UTC.
 */

export type DeliveryError = {
  at: string;
  agent_id: string;
  operation: "group.delivery";
  error_type: string;
  message: string;
  /** The messages the failed delivery was addressed with, by seq; absent on an entry recorded without them. */
  seqs?: number[];
};

export type GroupChatState = {
  guild_id: string;
  chat_seq: number;
  agent_message_count: number;
  agent_message_limit: number;
  dispatching: boolean;
  pending_agent_count: number;
  /** The agents in a group run right now; several when tags started them side by side. */
  /** The agents in a group run; `run_id` names the run each responds in. */
  active_agents: { id: string; name: string; run_id?: string }[];
  limit_reached: boolean;
  errors: DeliveryError[];
  /** The last message this operator has seen; null when they never opened the chat. */
  seen_through_seq?: number | null;
};

export type GroupMessage = {
  id: number;
  seq: number;
  author_type: "user" | "agent";
  author_name: string;
  author_agent_id: string | null;
  /** The run that produced an agent's post. */
  source_run_id: string | null;
  /** The earlier message in this guild that this post replies to, if any. */
  reply_to_seq: number | null;
  /** Markdown. Tags are written inline as `@name`. */
  content: string;
  tagged: string[];
  tagged_agent_ids: string[];
  tagged_user_ids: string[];
  /** The request this post asks, when it is an agent's question to an operator. */
  request_id: string | null;
  /** The request this post answers, when it is the operator's answer; only the server sets it. */
  answer_to_request_id: string | null;
  /** The objective of the guild this post is linked to. */
  objective_id: string | null;
  created_at: string;
};

/**
 * A group chat post; `reply_to_seq` answers an earlier message, `interrupt` stops the group runs
 * it targets, and `objective_id` is the objective its text mentions. Without `objective_id` a reply
 * takes the objective of the message it answers; null links none.
 */
export type GroupMessageInput = {
  content: string;
  interrupt?: boolean;
  reply_to_seq?: number;
  objective_id?: string | null;
};

/** Group chat messages past the operator's read cursor in one guild. */
export type UnreadChat = {
  guild_id: string;
  count: number;
};

export type Notifications = {
  /** The newest open issues of the guilds the operator operates. */
  issues: InboxIssue[];
  /** Every open blocking issue that disables an agent in those guilds, the oldest first. */
  disabling: InboxIssue[];
  /**
   * The open requests that wait on the operator, the oldest first: those addressed to them in the
   * guilds they operate, and those that need assignment in the guilds they administer.
   */
  requests: InboxRequest[];
  /** Every guild the operator can see with messages they have not read. */
  unread: UnreadChat[];
};

/** What the inbox stream says of a message posted in a guild the operator can see. */
export type MessageNotice = {
  guild_id: string;
  seq: number;
  author_type: "user" | "agent";
  author_name: string;
  /** The start of the message, up to 300 characters of markdown. */
  preview: string;
  /** The agent that wrote it, with its look; null for an operator's message. */
  agent: AgentBrief | null;
};
