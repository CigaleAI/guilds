import { X } from "lucide-react";
import { IconButton } from "@guildsrun/ui";
import { ObjectiveChip } from "../../app/ObjectiveChip";

type ComposerObjectiveStripProps = {
  guildId: string;
  /** The objective the message being written is linked to, and whether the message it answers gives it. */
  linked: { id: string | null; inherited: boolean };
  /** The guild's objective titles by id. */
  titles: ReadonlyMap<string, string>;
  onRemove: () => void;
};

/**
 * The objective the message being written is linked to, above the composer, with the way to link
 * none; nothing when it is linked to none.
 */
export function ComposerObjectiveStrip({
  guildId,
  linked,
  titles,
  onRemove,
}: ComposerObjectiveStripProps) {
  if (linked.id === null) return null;
  return (
    <div className="mb-2 flex items-center gap-2 rounded-xl bg-well px-3 py-2 text-sm">
      <span className="shrink-0 text-xs text-muted">
        {linked.inherited
          ? "This reply takes the objective of the message it answers"
          : "About the objective"}
      </span>
      <ObjectiveChip
        objective={{ guild_id: guildId, id: linked.id }}
        title={titles.get(linked.id)}
        className="min-w-0"
      />
      <span className="flex-1" />
      <IconButton
        icon={X}
        label="Remove the objective"
        variant="ghost"
        size={24}
        onClick={onRemove}
      />
    </div>
  );
}
