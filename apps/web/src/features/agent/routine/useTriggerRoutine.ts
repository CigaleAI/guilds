import { useNavigate } from "@tanstack/react-router";
import { useRef } from "react";
import { toast } from "@guildsrun/ui";
import type { RoutineState } from "@guildsrun/ui";
import { ApiError } from "../../../api/client";
import { useTriggerSchedule } from "../../../api/queries/schedules";

/** The routine a Trigger now press starts: its id, its title, and the agent it wakes. */
export type TriggeredRoutine = { scheduleId: string; title: string; agentId: string; agentName: string };

/**
 * Trigger now for a guild's routines: it starts one extra run, says which routine and agent it
 * started with a link to the run, and never retries on its own. One start is in flight at a time.
 * A refusal names its reason; a server error or a lost connection may come after the run started,
 * so it is reported as uncertain. `blockedReason` says why a row's button is disabled.
 */
export function useTriggerRoutine(guildId: string) {
  const trigger = useTriggerSchedule();
  const navigate = useNavigate();
  /** Whether a start is in flight; a second press can land before the pending render disables the button. */
  const starting = useRef(false);

  const start = (routine: TriggeredRoutine) => {
    if (starting.current) return;
    starting.current = true;
    trigger.mutate(
      { agentId: routine.agentId, scheduleId: routine.scheduleId },
      {
        onSettled: () => {
          starting.current = false;
        },
        onSuccess: ({ run_id }) =>
          toast({
            kind: "success",
            title: `Started ${routine.title} on ${routine.agentName}`,
            description: "The run is under way; its result shows in the run.",
            action: {
              label: "Open run",
              onClick: () =>
                void navigate({
                  to: "/guilds/$guildId/agents/$agentId",
                  params: { guildId, agentId: routine.agentId },
                  search: { run: run_id },
                }),
            },
          }),
        onError: (error) =>
          toast(
            error instanceof ApiError && error.status < 500
              ? { kind: "error", title: `Couldn't trigger ${routine.title}`, description: error.message }
              : {
                  kind: "warning",
                  title: `Not sure ${routine.title} started`,
                  description: `Check ${routine.agentName}'s run history before triggering it again.`,
                },
          ),
      },
    );
  };

  const blockedReason = (scheduleId: string, state: RoutineState): string | undefined => {
    if (trigger.isPending) {
      return trigger.variables.scheduleId === scheduleId ? "Starting…" : "Another routine is starting";
    }
    if (state.kind === "paused") return "Paused: resume the routine to trigger it";
    if (state.kind === "held") return "Held: this guild's routines are off";
    return undefined;
  };

  return { start, blockedReason };
}
