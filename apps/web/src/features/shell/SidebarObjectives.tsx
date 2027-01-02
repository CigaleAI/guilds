import { Link } from "@tanstack/react-router";
import { ArrowRight, Target } from "lucide-react";
import { CountBadge, Icon, SkeletonRows } from "@guildsrun/ui";
import { useObjectives } from "../../api/queries/objectives";
import type { ObjectiveList } from "../../api/types/objectives";
import type { OperatorRequest } from "../../api/types/requests";
import { useGuildRequests } from "../../api/queries/requests";
import { agentInCharge, stateLabel, waitingLabel } from "../objectives/objectives";
import { SidebarFlyout } from "./SidebarFlyout";

/** Counts are subsets of the active total. An objective can be blocked and await input. */
function objectiveSummary(
  active: ObjectiveList | undefined,
  requests: OperatorRequest[] | undefined,
) {
  const byId = new Map(requests?.map((request) => [request.id, request]));
  const unanswered = new Set(
    requests?.filter((request) => request.state === "open").map((request) => request.objective_id),
  );
  const rows = (active?.objectives ?? []).map((objective) => ({
    objective,
    needsInput:
      objective.state === "in_review" ||
      objective.waiting_on?.kind === "request" ||
      unanswered.has(objective.id),
  }));
  const total = active?.active_count;
  const partial = !!active?.next_before;
  const blocked = rows.filter(({ objective }) => objective.state === "blocked").length;
  const inputCount = rows.filter((row) => row.needsInput).length;
  const counts = [
    { label: "active", tone: "positive", value: total, incomplete: false },
    { label: "blocked", tone: "alert", value: blocked, incomplete: partial },
    {
      label: "waiting for input",
      tone: "warning",
      value: inputCount,
      incomplete: partial || (!requests && !!total),
    },
  ] as const;
  return { byId, rows, counts, partial };
}

type SidebarObjectivesProps = { guildId: string };

/** The selected guild's active work and links to the objectives behind the counts. */
export function SidebarObjectives({ guildId }: SidebarObjectivesProps) {
  const active = useObjectives(guildId, "active");
  const requests = useGuildRequests(guildId);
  const { byId, rows, counts, partial } = objectiveSummary(active.data, requests.data);
  const label = active.data
    ? "Objectives · " +
      counts
        .map(({ value, incomplete, label }) => `${value}${incomplete ? "+" : ""} ${label}`)
        .join(", ")
    : "Objectives";
  const chips = (showLabels: boolean) =>
    counts.map(({ label, tone, value, incomplete }) => (
      <span key={tone} className="inline-flex items-center gap-1">
        <CountBadge tone={tone} className="h-5.5 min-w-5.5 px-0.5 text-2xs" title={label}>
          {value}
          {incomplete ? "+" : ""}
        </CountBadge>
        {showLabels ? label : null}
      </span>
    ));

  return (
    <SidebarFlyout
      label={label}
      summary={
        <>
          <Icon icon={Target} />
          <span className="min-w-0 flex-1 truncate">Objectives</span>
          {active.data ? <span className="flex shrink-0 gap-1">{chips(false)}</span> : null}
        </>
      }
    >
      {active.isPending ? (
        <SkeletonRows rows={2} label="Loading objectives" />
      ) : active.isError ? (
        <p className="p-2 text-sm text-muted">Couldn't load objectives.</p>
      ) : !rows.length ? (
        <p className="p-2 text-sm text-muted">No active objectives.</p>
      ) : (
        <>
          <div className="flex flex-col gap-1 border-b border-line-2 px-2 py-2">
            <div className="flex flex-wrap items-center justify-between gap-1 text-xs font-semibold">
              {chips(true)}
            </div>
            {partial ? (
              <span className="text-xs text-muted">
                Showing the {rows.length} most recently changed.
              </span>
            ) : null}
            {requests.isError ? (
              <span className="text-xs text-muted">Couldn't load linked requests.</span>
            ) : null}
          </div>
          <div className="min-h-0 overflow-y-auto">
            {rows.map(({ objective, needsInput }) => (
              <Link
                key={objective.id}
                to="/guilds/$guildId/objectives/$objectiveId"
                params={{ guildId, objectiveId: objective.id }}
                className="flex flex-col gap-1 rounded-md p-2 text-sm hover:bg-well focus-visible:-outline-offset-2 selected:bg-well"
              >
                <span className="font-semibold break-words">{objective.title}</span>
                <span className="flex items-center gap-1.5">
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs font-semibold">
                    {objective.state === "blocked" ? (
                      <span className="size-2 rounded-full bg-alert" />
                    ) : !needsInput ? (
                      <span className="size-2 rounded-full bg-positive" />
                    ) : null}
                    {needsInput ? (
                      <span
                        role="img"
                        aria-label="Waiting for input"
                        title="Waiting for input"
                        className="size-2 rounded-full bg-warning"
                      />
                    ) : null}
                    {stateLabel[objective.state]}
                  </span>
                  <span className="truncate font-mono text-xs text-muted">
                    {agentInCharge(objective)}
                  </span>
                </span>
                {objective.waiting_on ? (
                  <span className="text-xs break-words text-muted">
                    Waiting on {waitingLabel(objective.waiting_on, byId)}
                  </span>
                ) : null}
              </Link>
            ))}
          </div>
        </>
      )}
      <Link
        to="/guilds/$guildId/objectives"
        params={{ guildId }}
        className="flex items-center justify-between border-t border-line-2 px-2 pt-2 pb-1 text-sm font-semibold text-signal-t hover:underline"
      >
        All objectives <Icon icon={ArrowRight} size={14} />
      </Link>
    </SidebarFlyout>
  );
}
