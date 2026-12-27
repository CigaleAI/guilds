import type { Run, RunKind, RunSummary } from "../../api/types/runs";
import type { Schedule } from "../../api/types/schedules";
import type { StatusBadgeStatus } from "@guildsrun/ui";
import { instanceSuffix } from "./instances/instances";

export const runKindLabel: Record<RunKind, string> = {
  direct: "Direct session",
  group: "Group chat",
  schedule: "Routine wake-up",
};

/** A run's name in lists: routine runs take their routine's description while it exists. */
export function runTitle(run: RunSummary, schedules?: readonly Schedule[]): string {
  const title =
    run.kind !== "schedule"
      ? runKindLabel[run.kind]
      : schedules?.find((schedule) => schedule.id === run.schedule_id)?.description ||
        runKindLabel.schedule;
  return `${title}${instanceSuffix(run.instance_ordinal)}`;
}

/** Run errors that stop a run for good: it cannot be resumed, only replaced by a new one. */
export function runIsCapped(run: Run): boolean {
  return run.errors.some(
    (error) =>
      error.operation === "generation.max_tool_calls" ||
      error.operation === "generation.max_input_tokens",
  );
}

export type RunState = {
  status: StatusBadgeStatus;
  label: string;
  /** The error that ended the run. */
  detail?: string;
};

/**
 * Where a run stands. An open run takes more messages whatever failed before; an ended run is
 * judged by the last error it recorded.
 */
export function runState(run: RunSummary): RunState {
  if (run.generating) return { status: "running", label: "Generating" };
  if (run.status === "active") return { status: "queued", label: "Open" };
  const last = run.errors.at(-1);
  if (!last) return { status: "ok", label: "Completed" };
  const detail = last.message || last.operation;
  if (last.operation === "generation.cancelled")
    return { status: "idle", label: "Cancelled", detail };
  if (last.operation.startsWith("generation.max_"))
    return { status: "warning", label: "Hit a limit", detail };
  return { status: "failed", label: "Failed", detail };
}
