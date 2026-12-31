import type { GuildOperator } from "../../api/types/guilds";
import type { OperatorRequest } from "../../api/types/requests";

/** Whether the request waits for this user's answer: open, addressed to them, and still theirs to answer. */
export function awaitsAnswerFrom(request: OperatorRequest, userId: string): boolean {
  return (
    request.state === "open" && !request.needs_assignment && request.recipient_user_id === userId
  );
}

/** The guild's requests that wait for this user's answer, in the order they are given: the oldest first. */
export function requestsAwaiting<R extends OperatorRequest>(
  requests: readonly R[],
  guildId: string,
  userId: string,
): R[] {
  return requests.filter(
    (request) => request.guild_id === guildId && awaitsAnswerFrom(request, userId),
  );
}

/** The request a banner shows, and where it sat in the list when it was chosen. */
export type RequestSelection = { id: string; index: number };

/**
 * The request the banner shows: the chosen one while it is listed, wherever new requests put it;
 * once it closed, the one that took its place, or the last; with none chosen, the oldest.
 */
export function selectedRequest<R extends OperatorRequest>(
  requests: readonly R[],
  selection: RequestSelection | null,
): R | undefined {
  if (selection === null) return requests[0];
  return (
    requests.find((request) => request.id === selection.id) ??
    requests[Math.min(selection.index, requests.length - 1)]
  );
}

/** The selection after `currentId` in the list, the first after the last. */
export function nextSelection(
  requests: readonly OperatorRequest[],
  currentId: string,
): RequestSelection | null {
  const at = requests.findIndex((request) => request.id === currentId);
  const index = (at + 1) % requests.length;
  const next = requests[index];
  return next ? { id: next.id, index } : null;
}

/** A question on one line, for a preview that is cut to the row's width. */
export function questionPreview(question: string): string {
  return question.replace(/\s+/g, " ").trim();
}

/** How a request reads to one viewer: who it waits on, or how it ended. */
export type RequestStanding =
  | { kind: "awaiting-you" }
  | { kind: "awaiting"; operator: string }
  | { kind: "needs-assignment" }
  | { kind: "answered"; by: string | null }
  | { kind: "withdrawn"; by: string | null };

export function requestStanding(request: OperatorRequest, viewerId: string): RequestStanding {
  if (request.state === "answered") return { kind: "answered", by: request.closed_by_name };
  if (request.state === "withdrawn") return { kind: "withdrawn", by: request.closed_by_name };
  if (request.needs_assignment) return { kind: "needs-assignment" };
  if (request.recipient_user_id === viewerId) return { kind: "awaiting-you" };
  return { kind: "awaiting", operator: request.recipient_name };
}

/** What the standing says on the question. */
export function standingLabel(standing: RequestStanding): string {
  if (standing.kind === "awaiting-you") return "Awaiting your answer";
  if (standing.kind === "awaiting") return `Awaiting ${standing.operator}`;
  if (standing.kind === "needs-assignment") return "Needs assignment";
  if (standing.kind === "answered") {
    return standing.by ? `Answered by ${standing.by}` : "Answered";
  }
  return standing.by ? `Withdrawn by ${standing.by}` : "Withdrawn";
}

/** The open requests whose question the chat no longer holds, which the log shows from their saved text. */
export function clearedQuestions(requests: readonly OperatorRequest[]): OperatorRequest[] {
  return requests.filter((request) => request.state === "open" && !request.question_in_chat);
}

/** The operators an admin may move an open request to: everyone on the roster but the operator it waits on. */
export function assignableOperators(
  request: OperatorRequest,
  operators: readonly GuildOperator[],
): GuildOperator[] {
  return operators.filter(
    (operator) => request.needs_assignment || operator.user_id !== request.recipient_user_id,
  );
}

/** What the banner says before the agent's name: how many requests wait, or that one does. */
export function bannerLead(count: number): string {
  return count === 1 ? "Awaiting your answer" : `${count} awaiting your answer`;
}
