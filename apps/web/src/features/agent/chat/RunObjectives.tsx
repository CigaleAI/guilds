import { useRunObjectives } from "../../../api/queries/objectives";
import { ObjectiveChip } from "../../../app/ObjectiveChip";

type RunObjectivesProps = { runId: string };

/**
 * The objectives a run is linked to, each as a chip that opens it: those it wrote to, posted a
 * message linked to, or started with in its prompt. Nothing for a run linked to none.
 */
export function RunObjectives({ runId }: RunObjectivesProps) {
  const objectives = useRunObjectives(runId).data;
  if (!objectives?.length) return null;
  return (
    <div aria-label="Objectives of this run" role="group" className="flex flex-wrap items-center gap-1.5">
      <span className="type-label text-muted">Objectives</span>
      {objectives.map((objective) => (
        <ObjectiveChip key={objective.id} objective={objective} title={objective.title} />
      ))}
    </div>
  );
}
