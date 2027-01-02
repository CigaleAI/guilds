import { useMemo } from "react";
import { useObjectives } from "../../api/queries/objectives";

/**
 * The titles of the guild's objectives by id, active and closed, for the chips that name the
 * objective of a message: those of the list's first page, the most recently changed.
 */
export function useObjectiveTitles(guildId: string): ReadonlyMap<string, string> {
  const objectives = useObjectives(guildId, "all").data?.objectives;
  return useMemo(
    () => new Map((objectives ?? []).map((objective) => [objective.id, objective.title])),
    [objectives],
  );
}
