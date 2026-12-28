import { hashKey, useIsFetching, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

/**
 * Whether a read of the query both started and succeeded since the component mounted, and none is
 * under way. Cached data, a failed read and a write to the cache do not count.
 */
export function useReadSinceMount(queryKey: QueryKey): boolean {
  const client = useQueryClient();
  const queryHash = hashKey(queryKey);
  const fetching = useIsFetching({ queryKey, exact: true }) > 0;
  // A read under way at mount can answer with what the server held before it.
  const startedBefore = useRef(fetching);
  const [readHash, setReadHash] = useState<string | null>(null);
  useEffect(
    () =>
      client.getQueryCache().subscribe((event) => {
        if (event.type !== "updated" || event.query.queryHash !== queryHash) return;
        if (event.action.type === "fetch") startedBefore.current = false;
        // A manual update is one the app wrote itself, such as a stream event's.
        const read = event.action.type === "success" && !event.action.manual;
        if (read && !startedBefore.current) setReadHash(queryHash);
      }),
    [client, queryHash],
  );
  return readHash === queryHash && !fetching;
}
