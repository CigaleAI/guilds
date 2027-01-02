import { Link } from "@tanstack/react-router";
import { PanelRightClose, PanelRightOpen, Plus } from "lucide-react";
import { useState } from "react";
import { useObjectives } from "../../api/queries/objectives";
import type { Agent } from "../../api/types/agents";
import type { Guild } from "../../api/types/guilds";
import type { Objective } from "../../api/types/objectives";
import type { OperatorRequest } from "../../api/types/requests";
import { useStoredFlag } from "../../app/storage";
import { Button, Icon, IconButton, PillCount, SkeletonRows } from "@guildsrun/ui";
import { NewObjectiveDialog } from "./NewObjectiveDialog";
import { agentInCharge } from "./objectives";
import { ObjectiveState } from "./ObjectiveState";
import { useRequestsById } from "./requestsById";

/** Where the browser keeps whether a guild's Objectives panel is collapsed. */
export function panelCollapsedKey(guildId: string): string {
  return `guilds-objectives-panel-collapsed:${guildId}`;
}

type PanelRowProps = { objective: Objective; requests: ReadonlyMap<string, OperatorRequest> };

/** An active objective in the panel: its title, its state with what it waits on, and the agent in charge. */
function PanelRow({ objective, requests }: PanelRowProps) {
  return (
    <li>
      <Link
        to="/guilds/$guildId/objectives/$objectiveId"
        params={{ guildId: objective.guild_id, objectiveId: objective.id }}
        className="flex flex-col gap-1 rounded-lg px-2.5 py-2 hover:bg-well"
      >
        <span className="line-clamp-2 text-sm font-semibold break-words">{objective.title}</span>
        <ObjectiveState objective={objective} requests={requests} />
        <span className="truncate font-mono text-xs text-muted">{agentInCharge(objective)}</span>
      </Link>
    </li>
  );
}

type ObjectivesPanelProps = { guild: Guild; agents: readonly Agent[] };

/**
 * The guild's active objectives beside its group chat, the most recently changed first, with New
 * objective at the top. It collapses to a rail, and the browser remembers that per guild.
 */
export function ObjectivesPanel({ guild, agents }: ObjectivesPanelProps) {
  const [collapsed, setCollapsed] = useStoredFlag(panelCollapsedKey(guild.id));
  const [opening, setOpening] = useState(false);
  const objectives = useObjectives(guild.id, "active");
  const requests = useRequestsById(guild.id);
  const count = objectives.data?.active_count ?? 0;

  if (collapsed) {
    return (
      <aside
        aria-label="Objectives"
        className="hidden shrink-0 flex-col items-center gap-2 border-l border-line px-1.5 py-3 lg:flex"
      >
        <IconButton
          icon={PanelRightOpen}
          label="Show the objectives"
          variant="ghost"
          size={36}
          onClick={() => setCollapsed(false)}
        />
        {count > 0 ? <PillCount>{count}</PillCount> : null}
      </aside>
    );
  }

  return (
    <aside
      aria-label="Objectives"
      className="hidden w-80 shrink-0 flex-col gap-2 border-l border-line px-3 py-3 lg:flex"
    >
      <div className="flex items-center gap-2">
        <Link
          to="/guilds/$guildId/objectives"
          params={{ guildId: guild.id }}
          className="type-label text-fg-2 hover:text-fg"
        >
          Objectives
        </Link>
        {count > 0 ? <PillCount>{count}</PillCount> : null}
        <span className="flex-1" />
        <IconButton
          icon={PanelRightClose}
          label="Hide the objectives"
          variant="ghost"
          size={24}
          onClick={() => setCollapsed(true)}
        />
      </div>
      <Button variant="secondary" size="sm" onClick={() => setOpening(true)}>
        <Icon icon={Plus} size={14} />
        New objective
      </Button>
      {objectives.isPending ? (
        <SkeletonRows rows={3} label="Loading objectives" />
      ) : objectives.isError ? (
        <p className="px-2.5 text-xs text-muted">
          Couldn't load the objectives: {objectives.error.message}
        </p>
      ) : objectives.data.objectives.length === 0 ? (
        <p className="px-2.5 text-xs text-muted">No active objective.</p>
      ) : (
        <ul className="-mx-1 flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-1">
          {objectives.data.objectives.map((objective) => (
            <PanelRow key={objective.id} objective={objective} requests={requests} />
          ))}
        </ul>
      )}
      <NewObjectiveDialog
        guild={guild}
        agents={agents}
        open={opening}
        onOpenChange={setOpening}
        onOpened={() => setOpening(false)}
      />
    </aside>
  );
}
