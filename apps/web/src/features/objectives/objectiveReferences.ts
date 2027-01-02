import { useMemo } from "react";
import { useObjectives } from "../../api/queries/objectives";
import type { ReferenceCandidate } from "@guildsrun/ui";
import { stateLabel } from "./objectives";

/** The guild's active objectives as the composer offers them after `#`: by title, with their state. */
export function useObjectiveReferences(guildId: string): readonly ReferenceCandidate[] {
  const objectives = useObjectives(guildId, "active").data?.objectives;
  return useMemo(
    () =>
      (objectives ?? []).map((objective) => ({
        id: objective.id,
        label: objective.title,
        hint: stateLabel[objective.state],
      })),
    [objectives],
  );
}
