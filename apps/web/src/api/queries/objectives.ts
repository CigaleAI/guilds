import {
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { api } from "../client";
import { chatKeys } from "./chat";
import { guildPath } from "./guilds";
import { requestKeys } from "./requests";
import type { GroupMessage } from "../types/chat";
import type {
  BriefEntryKey,
  BriefEntryText,
  NewBriefEntry,
  ObjectiveChange,
  ObjectiveDetail,
  ObjectiveInput,
  ObjectiveKey,
  ObjectiveList,
  ObjectiveListFilter,
  ObjectiveRun,
  ObjectiveSpecInput,
  ObjectiveTimeline,
  ObjectiveTimelineFilter,
  ObjectivesChanged,
  OpenedObjective,
  RunObjective,
} from "../types/objectives";

/**
 * Query keys of objectives. Identity is fixed for the page's life, so keys carry no user or org.
 * A guild's key covers its lists and its objectives; an objective's key covers the objective whole,
 * its timeline and its runs.
 */
export const objectiveKeys = {
  guildObjectives: (guildId: string) => ["guild", guildId, "objectives"] as const,
  objectiveLists: (guildId: string) => ["guild", guildId, "objectives", "list"] as const,
  objectiveList: (guildId: string, filter: ObjectiveListFilter) =>
    ["guild", guildId, "objectives", "list", filter] as const,
  objective: ({ guild_id, id }: ObjectiveKey) =>
    ["guild", guild_id, "objectives", "one", id] as const,
  objectiveDetail: ({ guild_id, id }: ObjectiveKey) =>
    ["guild", guild_id, "objectives", "one", id, "detail"] as const,
  timelines: ({ guild_id, id }: ObjectiveKey) =>
    ["guild", guild_id, "objectives", "one", id, "timeline"] as const,
  timeline: ({ guild_id, id }: ObjectiveKey, show: ObjectiveTimelineFilter) =>
    ["guild", guild_id, "objectives", "one", id, "timeline", show] as const,
  objectiveRuns: ({ guild_id, id }: ObjectiveKey) =>
    ["guild", guild_id, "objectives", "one", id, "runs"] as const,
  /** Under the run's key, so a re-read of the run re-reads the objectives it is linked to. */
  runObjectives: (runId: string) => ["run", runId, "objectives"] as const,
};

function objectivesPath(guildId: string): string {
  return `${guildPath(guildId)}/objectives`;
}

function objectivePath(objective: ObjectiveKey): string {
  return `${objectivesPath(objective.guild_id)}/${encodeURIComponent(objective.id)}`;
}

/**
 * The guild's objectives that `filter` keeps, the most recently changed first, with how many of the
 * guild's objectives are active whatever the filter. One page: the 200 most recently changed.
 */
export function useObjectives(guildId: string, filter: ObjectiveListFilter) {
  return useQuery({
    queryKey: objectiveKeys.objectiveList(guildId, filter),
    queryFn: () =>
      api<ObjectiveList>(`${objectivesPath(guildId)}?state=${encodeURIComponent(filter)}`),
  });
}

/** One objective whole: with its brief, its spec, the replaced versions of its spec, and its limits. */
export function useObjective(objective: ObjectiveKey) {
  return useQuery({
    queryKey: objectiveKeys.objectiveDetail(objective),
    queryFn: () => api<ObjectiveDetail>(objectivePath(objective)),
  });
}

/** An objective's timeline, newest first, a page at a time: its activity entries and its linked messages. */
export function useObjectiveTimeline(objective: ObjectiveKey, show: ObjectiveTimelineFilter) {
  return useInfiniteQuery({
    queryKey: objectiveKeys.timeline(objective, show),
    queryFn: ({ pageParam }) =>
      api<ObjectiveTimeline>(
        `${objectivePath(objective)}/timeline?show=${show}${pageParam ? `&before=${encodeURIComponent(pageParam)}` : ""}`,
      ),
    initialPageParam: "",
    getNextPageParam: (page) => page.next_before ?? undefined,
  });
}

/** The runs linked to an objective, the most recently linked first. */
export function useObjectiveRuns(objective: ObjectiveKey) {
  return useQuery({
    queryKey: objectiveKeys.objectiveRuns(objective),
    queryFn: () => api<ObjectiveRun[]>(`${objectivePath(objective)}/runs`),
  });
}

/** The objectives a run is linked to, in the order it was linked to them. */
export function useRunObjectives(runId: string) {
  return useQuery({
    queryKey: objectiveKeys.runObjectives(runId),
    queryFn: () => api<RunObjective[]>(`/api/runs/${encodeURIComponent(runId)}/objectives`),
  });
}

/**
 * Shows an objective as the server last sent it, and re-reads what a change to it changes: the
 * guild's lists, and the objective's timeline and runs.
 */
export function showObjective(client: QueryClient, objective: ObjectiveDetail): void {
  const key = { guild_id: objective.guild_id, id: objective.id };
  client.setQueryData<ObjectiveDetail>(objectiveKeys.objectiveDetail(key), objective);
  void client.invalidateQueries({ queryKey: objectiveKeys.objectiveLists(objective.guild_id) });
  void client.invalidateQueries({ queryKey: objectiveKeys.timelines(key) });
  void client.invalidateQueries({ queryKey: objectiveKeys.objectiveRuns(key) });
}

/**
 * Re-reads what `guild.objectives.changed` says may have changed: the guild's lists and the named
 * objective, or every objective of the guild when it names none. A request and a run name their
 * objectives by title, so the guild's requests, the inbox, and the objectives of open runs are
 * re-read too.
 */
export function rereadObjectives(
  client: QueryClient,
  guildId: string,
  change: ObjectivesChanged,
): void {
  if (change.objective_id === undefined) {
    void client.invalidateQueries({ queryKey: objectiveKeys.guildObjectives(guildId) });
  } else {
    const key = { guild_id: guildId, id: change.objective_id };
    void client.invalidateQueries({ queryKey: objectiveKeys.objectiveLists(guildId) });
    void client.invalidateQueries({ queryKey: objectiveKeys.objective(key) });
  }
  void client.invalidateQueries({ queryKey: requestKeys.guildRequests(guildId) });
  void client.invalidateQueries({ queryKey: chatKeys.notifications });
  void client.invalidateQueries({
    predicate: ({ queryKey }) => queryKey[0] === "run" && queryKey[2] === "objectives",
  });
}

/**
 * Opens an objective: the server creates it and posts its brief to the guild's chat, tagged to the
 * agent in charge. The message joins the cached chat.
 */
export function useOpenObjective(guildId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (objective: ObjectiveInput) =>
      api<OpenedObjective>(objectivesPath(guildId), { method: "POST", body: objective }),
    onSuccess: ({ objective, message }) => {
      showObjective(client, objective);
      client.setQueryData<GroupMessage[]>(chatKeys.chatMessages(guildId), (messages) =>
        messages && !messages.some((known) => known.seq === message.seq)
          ? [...messages, message]
          : messages,
      );
      void client.invalidateQueries({ queryKey: chatKeys.chatState(guildId) });
    },
  });
}

/** Changes an objective's title, summary, state, what it waits on, people, or links. */
export function useChangeObjective(objective: ObjectiveKey) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (change: ObjectiveChange) =>
      api<ObjectiveDetail>(objectivePath(objective), { method: "PATCH", body: change }),
    onSuccess: (changed) => showObjective(client, changed),
  });
}

/** Replaces an objective's whole spec, made from the version it names; a stale write is a 409. */
export function useSaveObjectiveSpec(objective: ObjectiveKey) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (spec: ObjectiveSpecInput) =>
      api<ObjectiveDetail>(`${objectivePath(objective)}/spec`, { method: "PUT", body: spec }),
    onSuccess: (changed) => showObjective(client, changed),
    // A refusal may mean the spec was written since it was shown: the objective is read again.
    onError: () =>
      void client.invalidateQueries({ queryKey: objectiveKeys.objectiveDetail(objective) }),
  });
}

/** Adds an entry to an objective's brief. */
export function useAddBriefEntry(objective: ObjectiveKey) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (entry: NewBriefEntry) =>
      api<ObjectiveDetail>(`${objectivePath(objective)}/brief`, { method: "POST", body: entry }),
    onSuccess: (changed) => showObjective(client, changed),
  });
}

function briefEntryPath(entry: BriefEntryKey): string {
  return `${objectivePath(entry.objective)}/brief/${encodeURIComponent(entry.id)}`;
}

/** Replaces the text of a brief entry. */
export function useWriteBriefEntry() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ entry, text }: BriefEntryText) =>
      api<ObjectiveDetail>(briefEntryPath(entry), { method: "PATCH", body: { text } }),
    onSuccess: (changed) => showObjective(client, changed),
  });
}

/** Removes a brief entry. */
export function useRemoveBriefEntry() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (entry: BriefEntryKey) =>
      api<ObjectiveDetail>(briefEntryPath(entry), { method: "DELETE" }),
    onSuccess: (changed) => showObjective(client, changed),
  });
}

/** Adds a note, one line, to an objective's activity. */
export function useAddObjectiveNote(objective: ObjectiveKey) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (reason: string) =>
      api<ObjectiveDetail>(`${objectivePath(objective)}/notes`, { method: "POST", body: { reason } }),
    onSuccess: (changed) => showObjective(client, changed),
  });
}
