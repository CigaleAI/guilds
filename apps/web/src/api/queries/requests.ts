import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../client";
import { chatKeys } from "./chat";
import { guildPath } from "./guilds";
import type {
  OperatorRequest,
  RequestAnswer,
  RequestAssignment,
  RequestKey,
} from "../types/requests";

/** Query keys of operator requests. Identity is fixed for the page's life, so keys carry no user or org. */
export const requestKeys = {
  guildRequests: (guildId: string) => ["guild", guildId, "requests"] as const,
};

function requestPath(request: RequestKey): string {
  return `${guildPath(request.guild_id)}/requests/${encodeURIComponent(request.id)}`;
}

/** The guild's open requests, and the settled ones whose question is still in the chat, oldest first. */
export function useGuildRequests(guildId: string) {
  return useQuery({
    queryKey: requestKeys.guildRequests(guildId),
    queryFn: () => api<OperatorRequest[]>(`${guildPath(guildId)}/requests`),
  });
}

/** `requests` with `request` in place of the one of its id, or added in the order they were asked. */
export function withRequest(
  requests: readonly OperatorRequest[],
  request: OperatorRequest,
): OperatorRequest[] {
  return [...requests.filter((known) => known.id !== request.id), request].sort(
    (a, b) => a.created_at.localeCompare(b.created_at) || a.question_seq - b.question_seq,
  );
}

/** Shows a request as the server last sent it: in its guild's cached requests, and in a re-read inbox. */
export function showRequest(client: QueryClient, request: OperatorRequest): void {
  client.setQueryData<OperatorRequest[]>(requestKeys.guildRequests(request.guild_id), (requests) =>
    requests ? withRequest(requests, request) : requests,
  );
  void client.invalidateQueries({ queryKey: chatKeys.notifications });
}

/** Re-reads a guild's requests and the inbox: what the server recorded replaces what the app showed. */
export function rereadRequests(client: QueryClient, guildId: string): void {
  void client.invalidateQueries({ queryKey: requestKeys.guildRequests(guildId) });
  void client.invalidateQueries({ queryKey: chatKeys.notifications });
}

/** Answers a request as its recipient: the answer is posted in the guild's chat and the request closes. */
export function useAnswerRequest() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ request, content }: RequestAnswer) =>
      api<OperatorRequest>(`${requestPath(request)}/answer`, { method: "POST", body: { content } }),
    onSuccess: (request) => showRequest(client, request),
    // A refusal may mean the request changed since it was shown: the recorded outcome is read again.
    onError: (_error, { request }) => rereadRequests(client, request.guild_id),
  });
}

/** Withdraws an open request; for guild admins. */
export function useWithdrawRequest() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (request: RequestKey) =>
      api<OperatorRequest>(`${requestPath(request)}/withdraw`, { method: "POST" }),
    onSuccess: (request) => showRequest(client, request),
    onError: (_error, request) => rereadRequests(client, request.guild_id),
  });
}

/** Moves an open request to another operator of its guild; for guild admins. */
export function useAssignRequest() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ request, userId }: RequestAssignment) =>
      api<OperatorRequest>(`${requestPath(request)}/recipient`, {
        method: "PUT",
        body: { user_id: userId },
      }),
    onSuccess: (request) => showRequest(client, request),
    onError: (_error, { request }) => rereadRequests(client, request.guild_id),
  });
}
