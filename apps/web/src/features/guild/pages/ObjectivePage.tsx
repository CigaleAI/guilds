import { Link, useParams } from "@tanstack/react-router";
import { ArrowLeft, SearchX } from "lucide-react";
import { useMemo } from "react";
import { ApiError } from "../../../api/client";
import { useGuildAgents } from "../../../api/queries/agents";
import { useGuild } from "../../../api/queries/guilds";
import { useObjective } from "../../../api/queries/objectives";
import type { Agent } from "../../../api/types/agents";
import { EmptyState, Icon, PageError, SkeletonRows } from "@guildsrun/ui";
import { GuildPage } from "./GuildPage";
import { ObjectiveActivity } from "../../objectives/ObjectiveActivity";
import { ObjectiveBrief } from "../../objectives/ObjectiveBrief";
import { ObjectiveHeader } from "../../objectives/ObjectiveHeader";
import { ObjectiveRuns } from "../../objectives/ObjectiveRuns";
import { ObjectiveSpec } from "../../objectives/ObjectiveSpec";
import { useRequestsById } from "../../objectives/requestsById";

const noAgents: readonly Agent[] = [];

type ObjectiveLoadErrorProps = { error: Error };

/** Why the objective did not load: it is not one of this guild's, or the request failed. */
function ObjectiveLoadError({ error }: ObjectiveLoadErrorProps) {
  if (error instanceof ApiError && error.status === 404) {
    return (
      <EmptyState
        icon={SearchX}
        title="This objective isn't here"
        description="It is not an objective of this guild."
      />
    );
  }
  return <PageError title="Couldn't load this objective" description={error.message} />;
}

/**
 * One objective: its header, its brief, its spec, its activity with the chat messages linked to
 * it, and the runs linked to it. Whoever sees the guild edits every part.
 */
export function ObjectivePage() {
  const { guildId, objectiveId } = useParams({ from: "/guilds/$guildId/objectives/$objectiveId" });
  const key = useMemo(() => ({ guild_id: guildId, id: objectiveId }), [guildId, objectiveId]);
  const objective = useObjective(key);
  const guild = useGuild(guildId);
  const agents = useGuildAgents(guildId);
  const requests = useRequestsById(guildId);

  return (
    <GuildPage>
      <Link
        to="/guilds/$guildId/objectives"
        params={{ guildId }}
        className="flex items-center gap-1.5 self-start text-sm font-semibold text-fg-2 hover:text-fg"
      >
        <Icon icon={ArrowLeft} size={14} />
        Objectives
      </Link>
      {objective.isError ? (
        <ObjectiveLoadError error={objective.error} />
      ) : !objective.data || !guild.data ? (
        <SkeletonRows rows={6} label="Loading the objective" />
      ) : (
        <>
          <ObjectiveHeader
            objective={objective.data}
            guild={guild.data}
            agents={agents.data ?? noAgents}
            requests={requests}
          />
          <ObjectiveBrief objective={objective.data} />
          <ObjectiveSpec key={objective.data.id} objective={objective.data} />
          <ObjectiveActivity objective={objective.data} />
          <ObjectiveRuns objective={key} />
        </>
      )}
    </GuildPage>
  );
}
