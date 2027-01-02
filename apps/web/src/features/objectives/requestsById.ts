import { useMemo } from "react";
import { useGuildRequests } from "../../api/queries/requests";
import type { OperatorRequest } from "../../api/types/requests";

const noRequests: readonly OperatorRequest[] = [];

/** The guild's loaded requests by id, which name the operator the request of a blocked objective waits on. */
export function useRequestsById(guildId: string): ReadonlyMap<string, OperatorRequest> {
  const requests = useGuildRequests(guildId).data ?? noRequests;
  return useMemo(() => new Map(requests.map((request) => [request.id, request])), [requests]);
}
