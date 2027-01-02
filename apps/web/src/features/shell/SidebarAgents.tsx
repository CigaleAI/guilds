import { Link } from "@tanstack/react-router";
import { AddAgentRow, AgentRow, Avatar } from "@guildsrun/ui";
import type { Agent } from "../../api/types/agents";
import type { Guild } from "../../api/types/guilds";
import type { Issue } from "../../api/types/issues";
import { agentLook, agentStateOf } from "../../app/agents";
import { SidebarFlyout } from "./SidebarFlyout";

type SidebarAgentsProps = {
  guild: Guild;
  agents: readonly Agent[];
  agentId: string | undefined;
  disablingIssues: ReadonlyMap<string, Issue>;
  brokenEmbeds: ReadonlyMap<string, string[]>;
  onAddAgent: () => void;
};

/** The selected agent or the guild's roster at a glance. */
export function SidebarAgents({
  guild,
  agents,
  agentId,
  disablingIssues,
  brokenEmbeds,
  onAddAgent,
}: SidebarAgentsProps) {
  const add = (
    <AddAgentRow
      name={guild.name}
      agentCount={agents.length}
      maxAgents={guild.max_agents}
      onAddAgent={onAddAgent}
    />
  );
  if (!agents.length) return add;

  const selected = agents.find((agent) => agent.id === agentId);
  const running = agents.filter(
    (agent) => agent.generating && !disablingIssues.has(agent.id),
  ).length;
  const count = `${agents.length} ${agents.length === 1 ? "agent" : "agents"}`;
  return (
    <SidebarFlyout
      previewOnHover
      label={`${guild.name} · ${count}, ${running} running${selected ? ", " + selected.name + " selected" : ""}`}
      summary={
        <>
          <span aria-hidden className="flex shrink-0">
            {(selected ? [selected] : agents.slice(0, 3)).map((agent) => (
              <Avatar
                key={agent.id}
                name={agent.name}
                {...agentLook(agent)}
                size={24}
                className="border-[1.5px] border-surface not-first:-ml-1.5"
              />
            ))}
          </span>
          {selected ? (
            <span className="min-w-0 flex-1 truncate font-mono">{selected.name}</span>
          ) : null}
          <span className={selected ? "shrink-0 text-xs text-muted" : "flex-1 truncate"}>
            {count}
          </span>
          {!selected && running > 0 ? (
            <span className="flex shrink-0 items-center gap-1 text-xs text-signal-t">
              <span className="size-1.5 rounded-full bg-signal" />
              {running} running
            </span>
          ) : null}
        </>
      }
    >
      <div className="flex items-center gap-2 px-2 py-1 text-sm font-semibold">
        <span className="flex-1 truncate">{guild.name}</span>
        <span className="text-xs text-muted">
          {agents.length} / {guild.max_agents}
        </span>
      </div>
      {agents.map((agent) => (
        <AgentRow
          key={agent.id}
          asChild
          name={agent.name}
          {...agentLook(agent)}
          state={agentStateOf(agent, disablingIssues.get(agent.id))}
          browser={agent.browser}
          subscription={agent.model_source === "subscription"}
          brokenLinks={brokenEmbeds.get(agent.id) ?? []}
          selected={agent.id === agentId}
          className="shrink-0 selected:bg-well"
        >
          <Link
            to="/guilds/$guildId/agents/$agentId"
            params={{ guildId: guild.id, agentId: agent.id }}
            search={{}}
          />
        </AgentRow>
      ))}
      {add}
    </SidebarFlyout>
  );
}
