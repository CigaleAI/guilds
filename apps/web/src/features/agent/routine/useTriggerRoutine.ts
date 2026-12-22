import { useNavigate } from "@tanstack/react-router";
import { useRef } from "react";
import { toast } from "@guildsrun/ui";
import type { Schedule } from "../../../api/types/schedules";
import { ApiError } from "../../../api/client";
import { useTriggerSchedule } from "../../../api/queries/schedules";

export type RoutineTrigger = {
  onTrigger: () => void;
  triggerBlocked: string | undefined;
};

/**
 * Trigger now for a guild's routines: it starts one extra run, says which routine and agent it
 * started with a link to the run, and never retries on its own. One start is in flight at a time.
 * A refusal names its reason; a server error or a lost connection may come after the run started,
 * so it is reported as uncertain. `blockedReason` says why a row's button is disabled.
 */
export function useTriggerRoutine(guildId: string) {
  const trigger = useTriggerSchedule(guildId);
  const navigate = useNavigate();
  /** Whether a start is in flight; a second press can land before the pending render disables the button. */
  const starting = useRef(false);

  const start = (routine: Schedule, agentName: string) => {
    if (routine.paused || starting.current) return;
    const title = routine.description.split("\n", 1)[0] || "routine";
    starting.current = true;
    trigger.mutate(
      { agentId: routine.agent_id, scheduleId: routine.id },
      {
        onSettled: () => {
          starting.current = false;
        },
        onSuccess: ({ run_id }) =>
          toast({
            kind: "success",
            title: `Started ${title} on ${agentName}`,
            description: "Open the run to follow its progress.",
            action: {
              label: "Open run",
              onClick: () =>
                void navigate({
                  to: "/guilds/$guildId/agents/$agentId",
                  params: { guildId, agentId: routine.agent_id },
                  search: { run: run_id },
                }),
            },
          }),
        onError: (error) =>
          toast(
            error instanceof ApiError && error.status < 500
              ? { kind: "error", title: `Couldn't trigger ${title}`, description: error.message }
              : {
                  kind: "warning",
                  title: `Not sure ${title} started`,
                  description: `Check ${agentName}'s run history before triggering it again.`,
                },
          ),
      },
    );
  };

  const blockedReason = (routine: Schedule): string | undefined => {
    if (trigger.isPending) {
      return trigger.variables.scheduleId === routine.id
        ? "Starting…"
        : "Another routine is starting";
    }
    if (routine.paused) return "Resume this routine to trigger it";
    return undefined;
  };

  return (routine: Schedule, agentName: string): RoutineTrigger => ({
    onTrigger: () => start(routine, agentName),
    triggerBlocked: blockedReason(routine),
  });
}
