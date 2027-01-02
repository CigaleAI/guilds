import type { AgentBrief } from "./agents";

/**
 * Shapes of the orchestrator's JSON API for operator requests, as the app reads them. Timestamps
 * are ISO-8601 in UTC.
 */

/** Where a request stands: waiting for its answer, answered by its operator, or withdrawn by an admin. */
export type RequestState = "open" | "answered" | "withdrawn";

/** A question an agent asked one operator of its guild in the group chat, and what became of it. */
export type OperatorRequest = {
  id: string;
  guild_id: string;
  state: RequestState;
  /** The agent that asked; null once it is deleted. */
  agent_id: string | null;
  agent_name: string;
  /** The operator asked; null once that user is deleted. */
  recipient_user_id: string | null;
  recipient_name: string;
  /** The recipient left the guild's roster: an admin assigns the open request before anyone answers. */
  needs_assignment: boolean;
  /** The question as it was asked, kept when the chat is cleared. */
  question: string;
  question_seq: number;
  /** Whether the question's message is still in the chat; false once the chat was cleared. */
  question_in_chat: boolean;
  answer: string | null;
  answer_seq: number | null;
  /** Who answered or withdrew it. */
  closed_by_user_id: string | null;
  closed_by_name: string | null;
  /** The objective the question is linked to, which the request keeps when the chat is cleared. */
  objective_id: string | null;
  /** That objective's title; null when the question is linked to none. */
  objective_title: string | null;
  created_at: string;
  closed_at: string | null;
};

/** A request as the inbox lists it: with the name of its guild and the look of its agent. */
export type InboxRequest = OperatorRequest & { guild_name: string; agent: AgentBrief | null };

/** A request, by its guild and its id. */
export type RequestKey = Pick<OperatorRequest, "id" | "guild_id">;

/** The answer an operator sends to a request. */
export type RequestAnswer = { request: RequestKey; content: string };

/** The operator an admin moves an open request to. */
export type RequestAssignment = { request: RequestKey; userId: string };
