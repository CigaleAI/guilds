import { Link } from "@tanstack/react-router";
import { Target } from "lucide-react";
import type { ObjectiveKey } from "../api/types/objectives";
import { Icon, cn } from "@guildsrun/ui";

type ObjectiveChipProps = {
  objective: ObjectiveKey;
  /** The objective's title; without it the chip reads "Objective". */
  title?: string | null | undefined;
  className?: string;
};

/** Names the objective a message, a request, or a run is linked to, and opens it. */
export function ObjectiveChip({ objective, title, className }: ObjectiveChipProps) {
  return (
    <Link
      to="/guilds/$guildId/objectives/$objectiveId"
      params={{ guildId: objective.guild_id, objectiveId: objective.id }}
      title={title ? `Open the objective ${title}` : "Open the objective"}
      className={cn(
        "inline-flex max-w-full items-center gap-1 self-start rounded-sm bg-t-plum px-1.5 py-0.5 text-xs font-semibold text-plum-t hover:underline",
        className,
      )}
    >
      <Icon icon={Target} size={14} className="shrink-0" />
      <span className="truncate">{title || "Objective"}</span>
    </Link>
  );
}
