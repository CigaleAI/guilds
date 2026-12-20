import { Play, Repeat, Shuffle } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "../../cn";
import { Icon } from "../../primitives/Icon";
import { Tag } from "../../primitives/Tag";
import { Tile } from "../../primitives/Tile";
import { OnOffSwitch } from "../controls/OnOffSwitch";

/** Whether a routine fires: on its next slot, paused by its owner, or held because the guild's routines are off. */
export type RoutineState =
  | {
      kind: "active";
      /** When it fires next, such as "14:00" or "Mon 00:00". */
      next: string;
    }
  | { kind: "paused" }
  | { kind: "held" };

export type RoutineRowProps = Omit<ComponentProps<"div">, "children" | "onSelect"> & {
  /** The routine's Markdown description. */
  description: string;
  /** The agent it wakes; left out where the agent is already known, such as its own inspector. */
  agentName?: string;
  /** A UTC cron expression, or a random wake window. */
  mode: "cron" | "window";
  /** Mono schedule: the cron expression, or the window such as "08:00–20:00 · 10× · Europe/Paris". */
  schedule: string;
  /** Human reading of the schedule, such as "Weekdays at 00:00 UTC". */
  scheduleLabel?: string;
  state: RoutineState;
  selected?: boolean;
  onSelect?: () => void;
  onPausedChange: (paused: boolean) => void;
  disabled?: boolean;
  /** Starts one extra run now; left out, the row has no Trigger now button. */
  onTrigger?: () => void;
  /** Why Trigger now is unavailable, such as a start already pending; set, the button is disabled. */
  triggerBlocked?: string | undefined;
};

/** A routine in a list: what it does, when and whom it wakes, when it fires next, and its On/Off. */
export function RoutineRow({
  description,
  agentName,
  mode,
  schedule,
  scheduleLabel,
  state,
  selected = false,
  onSelect,
  onPausedChange,
  disabled,
  onTrigger,
  triggerBlocked,
  className,
  ...props
}: RoutineRowProps) {
  const title = description.split("\n", 1)[0]!.replace(/^#+\s+/, "").replace(/\*\*|__|`/g, "");
  const status =
    state.kind === "active" ? (
      <span className="font-mono text-2xs whitespace-nowrap text-muted group-data-[selected=true]/routine:text-on-plum-muted">
        Next {state.next}
      </span>
    ) : (
      <Tag
        tone={state.kind === "held" ? "ochre" : "well"}
        className="group-data-[selected=true]/routine:bg-on-plum-hover group-data-[selected=true]/routine:text-on-plum"
      >
        {state.kind}
      </Tag>
    );

  return (
    <div
      data-selected={selected ? "true" : undefined}
      className={cn(
        "group/routine @container flex min-w-0 items-center gap-3 rounded-lg bg-paper p-3 text-fg",
        "data-[selected=true]:bg-plum data-[selected=true]:text-on-plum",
        className,
      )}
      {...props}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-current={selected ? "true" : undefined}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-md text-left"
      >
        <Tile
          size={36}
          tone="surface"
          className="group-data-[selected=true]/routine:bg-on-plum-hover group-data-[selected=true]/routine:text-on-plum"
        >
          <Icon
            icon={mode === "cron" ? Repeat : Shuffle}
            label={mode === "cron" ? "Cron" : "Random window"}
          />
        </Tile>
        <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
          <span className="max-w-full truncate text-md font-semibold">{title}</span>
          <span
            className="max-w-full truncate font-mono text-2xs text-muted group-data-[selected=true]/routine:text-on-plum-muted"
            title={scheduleLabel}
          >
            {schedule}
            {agentName ? ` · ${agentName}` : null}
            {scheduleLabel ? <span className="sr-only">, {scheduleLabel}</span> : null}
          </span>
          <span className="flex @md:hidden">{status}</span>
        </span>
        <span className="hidden shrink-0 @md:flex">{status}</span>
      </button>
      {onTrigger ? (
        <button
          type="button"
          onClick={onTrigger}
          disabled={triggerBlocked !== undefined}
          title={triggerBlocked ?? `Run now: ${title}${agentName ? ` · ${agentName}` : ""}`}
          aria-label={`Trigger now: ${title}${agentName ? ` on ${agentName}` : ""}`}
          className="flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs font-medium hover:bg-surface disabled:cursor-not-allowed disabled:opacity-50 group-data-[selected=true]/routine:hover:bg-on-plum-hover"
        >
          <Icon icon={Play} size={14} />
          <span className="hidden @md:inline">Trigger now</span>
        </button>
      ) : null}
      <OnOffSwitch
        label={`${description} routine`}
        value={state.kind !== "paused"}
        onValueChange={(on) => onPausedChange(!on)}
        disabled={disabled ?? false}
      />
    </div>
  );
}
