import { useCallback, useState } from "react";
import type { GroupMessage, GroupMessageInput } from "../../api/types/chat";

/**
 * What the operator chose for the message being written: an objective's id, null for none, or
 * undefined while they chose nothing.
 */
export type ObjectiveChoice = string | null | undefined;

/** The objective the message being written is linked to, and whether the message it answers gives it. */
export type LinkedObjective = { id: string | null; inherited: boolean };

/**
 * The objective a message is linked to once posted: the operator's choice, and without one the
 * objective of the message it answers.
 */
export function linkedObjective(
  choice: ObjectiveChoice,
  replied: Pick<GroupMessage, "objective_id"> | null,
): LinkedObjective {
  if (choice !== undefined) return { id: choice, inherited: false };
  const inherited = replied?.objective_id ?? null;
  return { id: inherited, inherited: inherited !== null };
}

/**
 * The text a composer opens with to mention an objective: `#` and its title, or none without an
 * objective or before its title is known.
 */
export function mentionText(
  titles: ReadonlyMap<string, string>,
  objectiveId: string | undefined,
): string {
  const title = objectiveId === undefined ? undefined : titles.get(objectiveId);
  return title ? `#${title} ` : "";
}

/**
 * What a post says about its objective: the operator's choice, null included so a reply takes
 * none, and nothing without a choice, which leaves the server's rule for replies to decide.
 */
export function objectiveOfPost(choice: ObjectiveChoice): Pick<GroupMessageInput, "objective_id"> {
  return choice === undefined ? {} : { objective_id: choice };
}

/** The operator's choice of objective for the message being written in one guild's composer. */
export type ComposerObjective = {
  choice: ObjectiveChoice;
  /** Links the message to an objective. */
  choose: (objectiveId: string) => void;
  /** Links the message to none, whatever the message it answers is linked to. */
  remove: () => void;
  /** Forgets the choice, once the message is sent. */
  reset: () => void;
};

/** Holds the choice for a guild's composer, starting at the objective the chat was opened with. */
export function useComposerObjective(guildId: string, openedWith?: string): ComposerObjective {
  const [held, setHeld] = useState<{ guildId: string; choice: ObjectiveChoice }>({
    guildId,
    choice: openedWith,
  });
  const choice = held.guildId === guildId ? held.choice : undefined;
  const choose = useCallback(
    (objectiveId: string) => setHeld({ guildId, choice: objectiveId }),
    [guildId],
  );
  const remove = useCallback(() => setHeld({ guildId, choice: null }), [guildId]);
  const reset = useCallback(() => setHeld({ guildId, choice: undefined }), [guildId]);
  return { choice, choose, remove, reset };
}
