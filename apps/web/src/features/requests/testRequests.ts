import type { InboxRequest, OperatorRequest } from "../../api/types/requests";

/** An open request to operator `u1` in `guild_1`, with the fields a test changes. */
export function openRequest(id: string, fields: Partial<OperatorRequest> = {}): OperatorRequest {
  return {
    id,
    guild_id: "guild_1",
    state: "open",
    agent_id: "agent_1",
    agent_name: "scout",
    recipient_user_id: "u1",
    recipient_name: "Ada",
    needs_assignment: false,
    question: "Which source should I use?",
    question_seq: 4,
    question_in_chat: true,
    answer: null,
    answer_seq: null,
    closed_by_user_id: null,
    closed_by_name: null,
    objective_id: null,
    objective_title: null,
    created_at: "2026-01-01T10:00:00.000Z",
    closed_at: null,
    ...fields,
  };
}

/** An open request as the inbox lists it. */
export function inboxRequest(id: string, fields: Partial<InboxRequest> = {}): InboxRequest {
  return { ...openRequest(id), guild_name: "Research", agent: null, ...fields };
}
