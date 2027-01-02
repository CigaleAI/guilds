import { Link } from "@tanstack/react-router";
import { useObjectiveRuns } from "../../api/queries/objectives";
import type { ObjectiveKey, ObjectiveRun } from "../../api/types/objectives";
import { formatCost, messageTime } from "../../app/format";
import { Banner, Button, SkeletonRows, StatusBadge } from "@guildsrun/ui";
import { runKindLabel } from "../agent/runState";
import { ObjectiveSection } from "./ObjectiveSection";

type LinkedRunProps = { run: ObjectiveRun; guildId: string };

/** A run linked to the objective: its agent, its kind, whether it is open, and its cost; it opens the run. */
function LinkedRun({ run, guildId }: LinkedRunProps) {
  return (
    <li>
      <Link
        to="/guilds/$guildId/agents/$agentId"
        params={{ guildId, agentId: run.agent_id }}
        search={{ run: run.run_id }}
        className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-surface px-4 py-2.5 text-sm hover:bg-paper"
      >
        <span className="font-mono font-semibold">{run.agent_name}</span>
        <span className="text-fg-2">{runKindLabel[run.kind]}</span>
        <StatusBadge status={run.status === "active" ? "queued" : "ok"}>
          {run.status === "active" ? "Open" : "Completed"}
        </StatusBadge>
        <span className="flex-1" />
        <span className="font-mono text-xs text-fg-2">{formatCost(run.cost_usd)}</span>
        <time dateTime={run.created_at} className="font-mono text-xs text-muted">
          {messageTime(run.created_at)}
        </time>
      </Link>
    </li>
  );
}

type ObjectiveRunsProps = { objective: ObjectiveKey };

/**
 * The runs linked to the objective: those that wrote to it, posted a message linked to it, or
 * started with it in their prompt. Each shows its own cost; one run can work on several
 * objectives, so the costs are not summed.
 */
export function ObjectiveRuns({ objective }: ObjectiveRunsProps) {
  const runs = useObjectiveRuns(objective);
  return (
    <ObjectiveSection title="Runs">
      {runs.isPending ? (
        <SkeletonRows rows={3} label="Loading the runs" />
      ) : runs.isError ? (
        <Banner
          tone="error"
          title="Couldn't load the runs"
          meta={runs.error.message}
          action={
            <Button variant="outline" size="sm" onClick={() => void runs.refetch()}>
              Retry
            </Button>
          }
        />
      ) : runs.data.length === 0 ? (
        <p className="text-sm text-muted">No run is linked to this objective yet.</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {runs.data.map((run) => (
            <LinkedRun key={run.run_id} run={run} guildId={objective.guild_id} />
          ))}
        </ul>
      )}
    </ObjectiveSection>
  );
}
