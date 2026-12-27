import {
  type QueryClient,
  type QueryKey,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { attachmentIdsOf } from "../attachments";
import { api } from "../client";
import { agentKeys } from "./agents";
import type { Run, RunDiff, RunMessage, RunSummary, NewRun, RunMessageInput } from "../types/runs";

/** Query keys of runs. Identity is fixed for the page's life, so keys carry no user or org. */
export const runKeys = {
  agentRuns: (agentId: string) => ["agent", agentId, "runs"] as const,
  run: (runId: string) => ["run", runId] as const,
  turnDiff: (runId: string, callId: string, repository: string) =>
    ["run", runId, "turn-diff", callId, repository] as const,
  runMessages: (runId: string) => ["run", runId, "messages"] as const,
};

const runPath = (runId: string) => `/api/runs/${encodeURIComponent(runId)}`;

/** Re-read a generating run or coach session if its stream falls silent. */
export const generatingPollMs = 2500;

/** Every run of an agent, most recently active first. */
export function useAgentRuns(agentId: string) {
  return useQuery({
    queryKey: runKeys.agentRuns(agentId),
    queryFn: () => api<RunSummary[]>(`/api/agents/${encodeURIComponent(agentId)}/runs?view=summary`),
    refetchInterval: (query) =>
      query.state.data?.some((run) => run.generating) ? generatingPollMs : false,
  });
}

export function useRun(runId: string | undefined) {
  return useQuery({
    queryKey: runKeys.run(runId ?? ""),
    queryFn: () => api<Run>(runPath(runId ?? "")),
    enabled: Boolean(runId),
    refetchInterval: (query) => (query.state.data?.generating ? generatingPollMs : false),
  });
}

/** A run's rows in order; the system prompt is seq 0. */
export function useRunMessages(runId: string | undefined) {
  return useQuery({
    queryKey: runKeys.runMessages(runId ?? ""),
    queryFn: () => api<RunMessage[]>(`${runPath(runId ?? "")}/messages`),
    enabled: Boolean(runId),
  });
}

/**
 * Re-reads the run, its messages, its agent and the agent's runs, once each. A read already under
 * way is dropped, since it may be older than what called for this one; invalidating alone keeps a
 * query's first read.
 */
export function reconcileRun(client: QueryClient, agentId: string, runId: string): void {
  // The run's key covers its messages, and the agent's key its runs.
  for (const queryKey of [runKeys.run(runId), agentKeys.agent(agentId)]) {
    void client.cancelQueries({ queryKey });
    void client.invalidateQueries({ queryKey });
  }
}

/**
 * Restarts the read of exactly this key if one is under way, so that an answer older than a
 * streamed change cannot undo it.
 */
export function restartPendingRead(client: QueryClient, queryKey: QueryKey): void {
  const read = { queryKey, exact: true };
  if (client.isFetching(read) === 0) return;
  void client.cancelQueries(read);
  void client.invalidateQueries(read);
}

/**
 * Takes a mutation's reply: it seeds a run not cached yet, and the run is re-read. The reply can
 * arrive after the stream has reported later changes, so it never replaces a cached run.
 */
function useRunRefresh(agentId: string) {
  const client = useQueryClient();
  return (run: Run) => {
    client.setQueryData<Run>(runKeys.run(run.id), (cached) => cached ?? run);
    reconcileRun(client, agentId, run.id);
  };
}

/** Starts a new conversation with the agent; generation begins at once. */
export function useStartRun(agentId: string) {
  const refresh = useRunRefresh(agentId);
  return useMutation({
    mutationFn: async ({ message, files, instance_id }: NewRun) => {
      const attachment_ids = await attachmentIdsOf(files);
      return api<Run>(`/api/agents/${encodeURIComponent(agentId)}/runs`, {
        method: "POST",
        body: {
          message,
          ...(attachment_ids.length ? { attachment_ids } : {}),
          ...(instance_id ? { instance_id } : {}),
        },
      });
    },
    onSuccess: refresh,
  });
}

/** Continues an active run with the operator's next message. */
export function useSendRunMessage(agentId: string) {
  const refresh = useRunRefresh(agentId);
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ runId, content, files }: RunMessageInput) => {
      const attachment_ids = await attachmentIdsOf(files);
      return api<Run>(`${runPath(runId)}/messages`, {
        method: "POST",
        body: {
          content,
          ...(attachment_ids.length ? { attachment_ids } : {}),
        },
      });
    },
    onMutate: async ({ runId }) => {
      await client.cancelQueries({ queryKey: runKeys.run(runId) });
      const previous = client.getQueryData<Run>(runKeys.run(runId));
      if (previous) client.setQueryData(runKeys.run(runId), { ...previous, generating: true });
      return { previous };
    },
    onError: (_error, { runId }, context) => {
      if (context?.previous) client.setQueryData(runKeys.run(runId), context.previous);
      reconcileRun(client, agentId, runId);
    },
    onSuccess: refresh,
  });
}

/** Stops the generation in flight; resolves once it has settled. */
export function useCancelRun(agentId: string) {
  const refresh = useRunRefresh(agentId);
  const client = useQueryClient();
  return useMutation({
    mutationFn: (runId: string) =>
      api<Run | undefined>(`${runPath(runId)}/cancel`, { method: "POST" }),
    onSuccess: (run, runId) => {
      if (run) refresh(run);
      else void client.invalidateQueries({ queryKey: runKeys.run(runId) });
    },
  });
}

/** Reopens an ended run so it takes messages again. */
export function useResumeRun(agentId: string) {
  const refresh = useRunRefresh(agentId);
  return useMutation({
    mutationFn: (runId: string) => api<Run>(`${runPath(runId)}/resume`, { method: "POST" }),
    onSuccess: refresh,
  });
}

/** Cancels the run's pending wake-up; the run shows none once it lands. */
export function useCancelWake() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (runId: string) => api<undefined>(`${runPath(runId)}/wake`, { method: "DELETE" }),
    onSuccess: (_reply, runId) => {
      client.setQueryData<Run>(runKeys.run(runId), (run) =>
        run ? { ...run, pending_wake: null } : run,
      );
    },
  });
}

/** The diff one turn of a subscription agent's run made in one repository, fetched on demand. */
export function useTurnDiff(runId: string, callId: string, repository: string | null) {
  return useQuery({
    queryKey: runKeys.turnDiff(runId, callId, repository ?? ""),
    enabled: Boolean(repository),
    staleTime: Infinity,
    queryFn: () =>
      api<RunDiff>(
        `${runPath(runId)}/turns/${encodeURIComponent(callId)}/changes/${encodeURIComponent(repository ?? "")}/diff`,
      ),
  });
}
