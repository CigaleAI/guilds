import { Link, useParams } from "@tanstack/react-router";
import { ScrollText } from "lucide-react";
import { useAgentTasks } from "../../api/queries/notes";
import { useGuildAgents } from "../../api/queries/agents";
import type { Agent } from "../../api/types/agents";
import type { TaskFile } from "../../api/types/notes";
import { agentLook } from "../../app/agents";
import { Avatar, Banner, EmptyState, SkeletonRows } from "@guildsrun/ui";

/** The guild's State sub-tab: every agent's saved Task, read-only, in roster order. */
export function GuildPromptsTab() {
  const { guildId } = useParams({ from: "/guilds/$guildId" });
  return <GuildPrompts key={guildId} guildId={guildId} />;
}

type GuildPromptsProps = { guildId: string };

function GuildPrompts({ guildId }: GuildPromptsProps) {
  const agents = useGuildAgents(guildId);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-10 md:py-6">
      <div className="mx-auto flex max-w-240 flex-col gap-4">
        <p className="text-sm text-fg-2">
          Each agent's Task, its standing purpose sent on every run. Edit one from the agent's
          Prompt tab.
        </p>
        {agents.isPending ? (
          <SkeletonRows rows={4} label="Loading agents" />
        ) : agents.isError ? (
          <Banner tone="error" title="Couldn't load the agents" meta={agents.error.message} />
        ) : agents.data.length === 0 ? (
          <EmptyState
            icon={ScrollText}
            title="No agents yet"
            description="This guild has no agent, so no Task to show."
          />
        ) : (
          <AgentPromptList guildId={guildId} agents={agents.data} />
        )}
      </div>
    </div>
  );
}

type AgentPromptListProps = { guildId: string; agents: readonly Agent[] };

function AgentPromptList({ guildId, agents }: AgentPromptListProps) {
  const tasks = useAgentTasks(agents.map((agent) => agent.id));
  return agents.map((agent, index) => {
    const task = tasks[index];
    return (
      <AgentPromptCard
        key={agent.id}
        guildId={guildId}
        agent={agent}
        task={task?.data}
        error={task?.error ?? null}
      />
    );
  });
}

type AgentPromptCardProps = {
  guildId: string;
  agent: Agent;
  task: TaskFile | undefined;
  error: Error | null;
};

/** One agent's saved Task under its avatar and name, which link to its Prompt tab. */
export function AgentPromptCard({ guildId, agent, task, error }: AgentPromptCardProps) {
  return (
    <section className="flex flex-col overflow-hidden rounded-xl bg-surface">
      <Link
        to="/guilds/$guildId/agents/$agentId/prompt"
        params={{ guildId, agentId: agent.id }}
        className="flex w-fit items-center gap-2.5 px-4 pt-3 font-semibold hover:underline"
      >
        <Avatar name={agent.name} size={24} {...agentLook(agent)} />
        {agent.name}
      </Link>
      <div className="px-4 py-3">
        {error ? (
          <Banner tone="error" title="Couldn't load this Task" meta={error.message} />
        ) : task === undefined ? (
          <SkeletonRows rows={2} label={`Loading ${agent.name}'s Task`} />
        ) : task.content.trim() === "" ? (
          <p className="text-sm text-muted">No Task yet.</p>
        ) : (
          <p className="text-sm break-words whitespace-pre-wrap text-fg-2">{task.content}</p>
        )}
      </div>
    </section>
  );
}
