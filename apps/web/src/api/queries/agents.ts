import {
  type QueryClient,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import { api } from "../client";
import { guildKeys } from "./guildKeys";
import { scheduleKeys } from "./scheduleKeys";
import type {
  Agent,
  AgentDetail,
  AgentSettingsInput,
  AgentUsage,
  Machine,
  MachineInput,
  AgentHarness,
  AgentInstance,
  AgentInstances,
  InstanceAddInput,
  Harness,
  HarnessOffer,
  HarnessCheck,
  MachineUpdate,
  NewAgent,
} from "../types/agents";

/**
 * Query keys of agents and the machines they run on. Identity is fixed for the page's life, so keys
 * carry no user or org.
 */
export const agentKeys = {
  agents: (guildId: string) => ["guild", guildId, "agents"] as const,
  /** Machines and the agents on them; any agent placement, move or deletion refreshes it. */
  machinesAll: ["machines"] as const,
  orgMachines: (orgId: string) => ["machines", orgId] as const,
  agent: (agentId: string) => ["agent", agentId] as const,
  agentHarness: (agentId: string) => ["agent", agentId, "harness"] as const,
  harnesses: ["harnesses"] as const,
  agentUsage: (agentId: string) => ["agent", agentId, "usage"] as const,
  agentInstances: (agentId: string) => ["agent", agentId, "instances"] as const,
};

/** A guild's agents. Built here rather than from `guildPath`: the guilds module imports this one to refresh machines. */
const guildAgentsPath = (guildId: string) => `/api/guilds/${encodeURIComponent(guildId)}/agents`;

export function useGuildAgents(guildId: string) {
  return useQuery({
    queryKey: agentKeys.agents(guildId),
    queryFn: () => api<Agent[]>(guildAgentsPath(guildId)),
  });
}

/** Agents for every listed guild, as the sidebar shows them. */
export function useAgentsByGuild(guildIds: readonly string[]) {
  return useQueries({
    queries: guildIds.map((guildId) => ({
      queryKey: agentKeys.agents(guildId),
      queryFn: () => api<Agent[]>(guildAgentsPath(guildId)),
    })),
    combine: (results) => {
      const byGuild = new Map<string, Agent[]>();
      results.forEach((result, index) => {
        const guildId = guildIds[index];
        if (guildId && result.data) byGuild.set(guildId, result.data);
      });
      return byGuild;
    },
  });
}

export function useAgent(agentId: string) {
  return useQuery({
    queryKey: agentKeys.agent(agentId),
    queryFn: () => api<AgentDetail>(`/api/agents/${encodeURIComponent(agentId)}`),
  });
}

/** What the box offers of harnesses: each one's models and efforts; fixed while the server runs. */
function harnessOfferQuery() {
  return {
    queryKey: agentKeys.harnesses,
    queryFn: () => api<HarnessOffer>("/api/harnesses"),
    staleTime: Infinity,
  };
}

/** The models each harness offers, and the efforts they run at. */
export function useHarnessCatalog() {
  return useQuery({ ...harnessOfferQuery(), select: (data: HarnessOffer) => data.harnesses });
}

/** Each harness's credentials for the agent; read fresh, since grants and logins change elsewhere. */
export function useAgentHarness(agentId: string) {
  return useQuery({
    queryKey: agentKeys.agentHarness(agentId),
    staleTime: 0,
    queryFn: () => api<AgentHarness>(`/api/agents/${encodeURIComponent(agentId)}/harness`),
  });
}

/** Checks the agent's home for a harness's login, starting its instance; the credentials then re-read. */
export function useCheckHarness(agentId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (harness: Harness) =>
      api<HarnessCheck>(`/api/agents/${encodeURIComponent(agentId)}/harness/check`, {
        method: "POST",
        body: { harness },
      }),
    onSettled: () => void client.invalidateQueries({ queryKey: agentKeys.agentHarness(agentId) }),
  });
}

const instancesPath = (agentId: string) => `/api/agents/${encodeURIComponent(agentId)}/instances`;

/**
 * The agent's instances, lowest ordinal first, and how many its plan allows. With `live`, while
 * the agent generates, it is read again every few seconds so each one's state stays current.
 */
export function useAgentInstances(agentId: string, live = false) {
  return useQuery({
    queryKey: agentKeys.agentInstances(agentId),
    queryFn: () => api<AgentInstances>(instancesPath(agentId)),
    refetchInterval: live ? 5000 : false,
  });
}

/** An agent and the guild it belongs to. */
export type AgentActivityIds = { guildId: string; agentId: string };

/**
 * Re-reads the agent and its guild's agents, nothing under the agent: the instances that showed
 * the activity outdated stay as read. A read still pending is joined, never restarted, so calls
 * made while it is slow add no request.
 */
export function reconcileAgentActivity(
  client: QueryClient,
  { guildId, agentId }: AgentActivityIds,
) {
  void client.invalidateQueries(
    { queryKey: agentKeys.agent(agentId), exact: true },
    { cancelRefetch: false },
  );
  void client.invalidateQueries(
    { queryKey: agentKeys.agents(guildId), exact: true },
    { cancelRefetch: false },
  );
}

/**
 * Re-reads the agent and its guild's agents whenever instances read at `instancesReadAt` show the
 * agent's activity is `outdated`, as when its runs end with no Chat open to say so.
 */
export function useReconcileAgentActivity(
  guildId: string,
  agentId: string,
  outdated: boolean,
  instancesReadAt: number,
) {
  const client = useQueryClient();
  useEffect(() => {
    if (!outdated) return;
    reconcileAgentActivity(client, { guildId, agentId });
  }, [client, guildId, agentId, outdated, instancesReadAt]);
}

/** Adds an instance at `ordinal`; with `copy_logins`, its browser starts with the first instance's profile. */
export function useAddInstance(agentId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: InstanceAddInput) =>
      api<Pick<AgentInstance, "id" | "ordinal" | "state">>(instancesPath(agentId), {
        method: "POST",
        body: input,
      }),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: agentKeys.agentInstances(agentId) });
      refreshMachines(client);
    },
  });
}

/** Stops one instance: its container goes, its home stays, and its next work starts it again. */
export function stopInstanceMutation(client: QueryClient, agentId: string) {
  return {
    mutationFn: (instanceId: string) =>
      api<void>(`${instancesPath(agentId)}/${encodeURIComponent(instanceId)}/stop`, { method: "POST" }),
    onSettled: () =>
      void client.invalidateQueries({ queryKey: agentKeys.agentInstances(agentId) }),
  };
}

export function useStopInstance(agentId: string) {
  const client = useQueryClient();
  return useMutation(stopInstanceMutation(client, agentId));
}

/** Refreshes what an instance's removal changes: the agent's instances, its and its guild's routines, and machines. */
export function refreshAfterInstanceRemoved(
  client: QueryClient,
  { guildId, agentId }: AgentActivityIds,
) {
  void client.invalidateQueries({ queryKey: agentKeys.agentInstances(agentId) });
  void client.invalidateQueries({ queryKey: scheduleKeys.agentSchedules(agentId) });
  void client.invalidateQueries({ queryKey: guildKeys.guildSchedules(guildId) });
  refreshMachines(client);
}

/** The removal of one of the agent's instances by id, and the refresh that follows it, even a failed one. */
export function removeInstanceMutation(client: QueryClient, ids: AgentActivityIds) {
  return {
    mutationFn: (instanceId: string) =>
      api<void>(`${instancesPath(ids.agentId)}/${encodeURIComponent(instanceId)}`, { method: "DELETE" }),
    onSettled: () => refreshAfterInstanceRemoved(client, ids),
  };
}

/**
 * Removes one instance, never the first: its runs stay, its home goes. Routines pinned to it
 * are paused, and the agent's and guild's routines are read again to show it.
 */
export function useRemoveInstance(agentId: string, guildId: string) {
  const client = useQueryClient();
  return useMutation(removeInstanceMutation(client, { guildId, agentId }));
}

export function useAgentUsage(agentId: string) {
  return useQuery({
    queryKey: agentKeys.agentUsage(agentId),
    queryFn: () => api<AgentUsage>(`/api/agents/${encodeURIComponent(agentId)}/usage`),
  });
}

/**
 * Saves the agent's name, model settings, machine, focus and look. Switching the browser on counts
 * against the plan's browser-agent limit; a new machine moves the agent and its home there.
 */
export function useSaveAgentSettings(agentId: string, guildId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: AgentSettingsInput) =>
      api<AgentDetail>(`/api/agents/${encodeURIComponent(agentId)}/config`, {
        method: "PUT",
        body: input,
      }),
    onSuccess: (agent) => {
      client.setQueryData(agentKeys.agent(agentId), agent);
      void client.invalidateQueries({ queryKey: agentKeys.agents(guildId) });
      void client.invalidateQueries({ queryKey: agentKeys.agentUsage(agentId) });
      void client.invalidateQueries({ queryKey: agentKeys.agentHarness(agentId) });
      refreshMachines(client);
    },
  });
}

/**
 * Deletes the agent with its runs, routines, Memory, home, usage row and the access rows naming it;
 * every note and file stays, and for an agent of a private guild those with no home whose access rows
 * all named the agent are first homed in that guild.
 */
export function useDeleteAgent(guildId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (agentId: string) =>
      api<undefined>(`/api/agents/${encodeURIComponent(agentId)}`, { method: "DELETE" }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: agentKeys.agents(guildId) });
      refreshMachines(client);
    },
  });
}

const machinesPath = (orgId: string) => `/api/orgs/${encodeURIComponent(orgId)}/machines`;

/**
 * Refreshes every read that shows machines or the memory their agents plan to use: the machine
 * lists and the recipe apply previews.
 */
/**
 * Refetches each agent's config and harness view, which a change to the repositories it can use
 * changes: a repository gone from them leaves its picks.
 */
export function refreshAgentRepositories(client: QueryClient) {
  void client.invalidateQueries({
    predicate: (query) =>
      query.queryKey[0] === "agent" && (query.queryKey.length === 2 || query.queryKey[2] === "harness"),
  });
}

export function refreshMachines(client: QueryClient) {
  void client.invalidateQueries({ queryKey: agentKeys.machinesAll });
  void client.invalidateQueries({
    predicate: (query) => query.queryKey[0] === "recipes" && query.queryKey[2] === "preview",
  });
}

/** The organisation's machines, each with its agents, their planned load, and its disk. */
export function useOrgMachines(orgId: string) {
  return useQuery({
    queryKey: agentKeys.orgMachines(orgId),
    queryFn: () => api<Machine[]>(machinesPath(orgId)),
  });
}

/** A new machine; owners and admins only. */
export function useCreateMachine(orgId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: MachineInput) =>
      api<Machine>(machinesPath(orgId), { method: "POST", body: input }),
    onSuccess: () => refreshMachines(client),
  });
}

/**
 * Renames, resizes, or changes the disk cap of a machine; owners and admins only. A larger size
 * restarts each running instance on it once it is not generating; a smaller one stops them first, and
 * is refused while one generates.
 */
export function useUpdateMachine(orgId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ machineId, input }: MachineUpdate) =>
      api<Machine>(`${machinesPath(orgId)}/${encodeURIComponent(machineId)}`, {
        method: "PATCH",
        body: input,
      }),
    onSuccess: (machine) => {
      refreshMachines(client);
      for (const agent of machine.agents) {
        void client.invalidateQueries({ queryKey: agentKeys.agent(agent.id) });
        void client.invalidateQueries({ queryKey: agentKeys.agents(agent.guild_id) });
      }
    },
  });
}

/** Deletes a machine with no agents on it; owners and admins only. */
export function useDeleteMachine(orgId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (machineId: string) =>
      api<undefined>(`${machinesPath(orgId)}/${encodeURIComponent(machineId)}`, {
        method: "DELETE",
      }),
    onSuccess: () => refreshMachines(client),
  });
}

/** A new agent in the guild, on the machine named, or the organisation's only one; its focus seeds its Prompt. */
export function useCreateAgent(guildId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: NewAgent) => api<AgentDetail>(guildAgentsPath(guildId), { method: "POST", body: input }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: agentKeys.agents(guildId) });
      refreshMachines(client);
    },
  });
}
