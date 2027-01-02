import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { Plus, Target } from "lucide-react";
import { useState } from "react";
import { useGuildAgents } from "../../../api/queries/agents";
import { useGuild } from "../../../api/queries/guilds";
import { useObjectives } from "../../../api/queries/objectives";
import type { Objective, ObjectiveListFilter } from "../../../api/types/objectives";
import type { OperatorRequest } from "../../../api/types/requests";
import { relativeTime } from "../../../app/format";
import { Banner, Button, EmptyState, Icon, Segmented, SkeletonRows } from "@guildsrun/ui";
import { GuildPage } from "./GuildPage";
import { NewObjectiveDialog } from "../../objectives/NewObjectiveDialog";
import { ObjectiveState } from "../../objectives/ObjectiveState";
import { agentInCharge, filterLabel, listFilters, operatorName } from "../../objectives/objectives";
import { useRequestsById } from "../../objectives/requestsById";

type ObjectiveListRowProps = {
  objective: Objective;
  requests: ReadonlyMap<string, OperatorRequest>;
};

/** One objective of the list: its title and state, its summary, its people, and when it last changed. */
function ObjectiveListRow({ objective, requests }: ObjectiveListRowProps) {
  const operator = operatorName(objective);
  return (
    <Link
      to="/guilds/$guildId/objectives/$objectiveId"
      params={{ guildId: objective.guild_id, objectiveId: objective.id }}
      className="flex flex-col gap-1.5 rounded-xl bg-surface px-4 py-3 hover:bg-paper"
    >
      <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <span className="min-w-0 text-md font-semibold break-words">{objective.title}</span>
        <ObjectiveState objective={objective} requests={requests} />
      </span>
      <span className="text-sm break-words text-fg-2">{objective.summary}</span>
      <span className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted">
        <span>
          In charge: <span className="font-mono">{agentInCharge(objective)}</span>
        </span>
        <span>Operator: {operator ?? "nobody"}</span>
        <span>Changed {relativeTime(objective.updated_at)}</span>
      </span>
    </Link>
  );
}

/**
 * The guild's Objectives tab: every objective the filter in the address keeps, the most recently
 * changed first, and New objective.
 */
export function ObjectivesTab() {
  const { guildId } = useParams({ from: "/guilds/$guildId" });
  const { show } = useSearch({ from: "/guilds/$guildId/objectives" });
  const filter: ObjectiveListFilter = show ?? "active";
  const navigate = useNavigate();
  const guild = useGuild(guildId);
  const agents = useGuildAgents(guildId);
  const objectives = useObjectives(guildId, filter);
  const requests = useRequestsById(guildId);
  const [opening, setOpening] = useState(false);

  return (
    <GuildPage>
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-60 flex-1 text-sm text-fg-2">
          Each objective is one piece of work the guild tracks from the ask to the outcome: its
          brief, its spec, where it stands, and every change made to it.
        </p>
        <Button size="sm" disabled={!guild.data} onClick={() => setOpening(true)}>
          <Icon icon={Plus} size={14} />
          New objective
        </Button>
      </div>
      <Segmented
        size="sm"
        label="Objectives shown"
        className="self-start"
        value={filter}
        onValueChange={(next) =>
          void navigate({
            to: "/guilds/$guildId/objectives",
            params: { guildId },
            search: next === "active" ? {} : { show: next },
            replace: true,
          })
        }
        options={listFilters.map((value) => ({
          value,
          label: filterLabel[value],
          ...(value === "active" && objectives.data
            ? { count: objectives.data.active_count }
            : {}),
        }))}
      />

      {objectives.isPending ? (
        <SkeletonRows rows={4} label="Loading objectives" />
      ) : objectives.isError ? (
        <Banner
          tone="error"
          title="Couldn't load the objectives"
          meta={objectives.error.message}
          action={
            <Button variant="outline" size="sm" onClick={() => void objectives.refetch()}>
              Retry
            </Button>
          }
        />
      ) : objectives.data.objectives.length === 0 ? (
        <EmptyState
          icon={Target}
          title={filter === "all" ? "No objectives yet" : `No ${filterLabel[filter].toLowerCase()} objectives`}
          description="An agent opens an objective when its Prompt asks for one, and so can you."
        />
      ) : (
        <div className="flex flex-col gap-2">
          {objectives.data.objectives.map((objective) => (
            <ObjectiveListRow key={objective.id} objective={objective} requests={requests} />
          ))}
          {objectives.data.next_before !== null ? (
            <p className="text-xs text-muted">
              Showing the {objectives.data.objectives.length} most recently changed.
            </p>
          ) : null}
        </div>
      )}

      {guild.data ? (
        <NewObjectiveDialog
          guild={guild.data}
          agents={agents.data ?? []}
          open={opening}
          onOpenChange={setOpening}
          onOpened={(objective) =>
            void navigate({
              to: "/guilds/$guildId/objectives/$objectiveId",
              params: { guildId, objectiveId: objective.id },
            })
          }
        />
      ) : null}
    </GuildPage>
  );
}
