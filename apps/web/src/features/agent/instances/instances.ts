import type { AgentInstance, Harness } from "../../../api/types/agents";
import type { Run } from "../../../api/types/runs";

/** How an instance is named where several are shown: `#2`. */
export function instanceLabel(ordinal: number): string {
  return `#${ordinal}`;
}

/** The lowest ordinal no instance holds, from 2; null when the plan allows no more. */
export function nextOrdinal(
  instances: readonly Pick<AgentInstance, "ordinal">[],
  max: number,
): number | null {
  if (instances.length >= max) return null;
  const taken = new Set(instances.map((instance) => instance.ordinal));
  for (let ordinal = 2; ordinal <= max; ordinal += 1) {
    if (!taken.has(ordinal)) return ordinal;
  }
  return null;
}

/** What an instance's row says it is doing. */
export function instanceStatus(instance: Pick<AgentInstance, "state" | "generating">): string {
  switch (instance.state) {
    case "provisioning":
      return "Setting up";
    case "moving":
      return "Moving";
    case "removing":
      return "Removing";
    case "ready":
      return instance.generating ? "Running" : "Ready";
  }
}

/**
 * Whether the instance's home has no login for the harness a subscription agent runs on, so new
 * work passes it over while another instance can take it. False for an agent on a key.
 */
export function loginMissing(
  instance: Pick<AgentInstance, "logins">,
  harness: Harness | null,
): boolean {
  return harness !== null && instance.logins[harness] === undefined;
}

/** Whether an instance's home has the login of the harness its agent runs on. */
export type InstanceSignIn = { ordinal: number; signedIn: boolean };

/**
 * Each instance's sign-in to the harness a subscription agent runs on, as each home needs its own;
 * empty with one instance or on a key.
 */
export function instanceSignIns(
  instances: readonly Pick<AgentInstance, "ordinal" | "logins">[],
  harness: Harness | null,
): InstanceSignIn[] {
  if (instances.length < 2 || harness === null) return [];
  return instances.map((instance) => ({
    ordinal: instance.ordinal,
    signedIn: !loginMissing(instance, harness),
  }));
}

/** The disk every instance's home takes, as last measured; null before any was measured. */
export function totalWorkspaceMib(
  instances: readonly Pick<AgentInstance, "workspace_mib">[],
): number | null {
  const measured = instances.flatMap((instance) =>
    instance.workspace_mib === null ? [] : [instance.workspace_mib],
  );
  return measured.length ? measured.reduce((total, mib) => total + mib, 0) : null;
}

/** The generating run of an instance; a run without an instance belongs to the agent's first. */
export function instanceRunningRunId(
  runs: readonly Pick<Run, "id" | "agent_id" | "instance_id" | "generating">[],
  instanceId: string,
): string | undefined {
  return runs.find((run) => run.generating && (run.instance_id ?? run.agent_id) === instanceId)?.id;
}

/** `2 of 3 running` on an agent with several instances; null with one. */
export function runningSummary(
  instances: readonly Pick<AgentInstance, "generating">[],
): string | null {
  if (instances.length < 2) return null;
  return `${instances.filter((instance) => instance.generating).length} of ${instances.length} running`;
}

/**
 * Whether the agent read as generating is outdated: its instances, read since, show none
 * generating. False while the instances are not loaded (an empty list).
 */
export function activityOutdated(
  agentGenerating: boolean,
  instances: readonly Pick<AgentInstance, "generating">[],
): boolean {
  return (
    agentGenerating && instances.length > 0 && !instances.some((instance) => instance.generating)
  );
}

/** The picker's value for "let dispatch choose". */
export const ANY_INSTANCE = "any";

/** An option of an instance picker. */
export type InstanceOption = { value: string; label: string; description?: string };

/**
 * A picker's options for a new session, the CLI or the Browser: Any (with `withAny`), then each
 * ready instance. Empty while fewer than two are ready, so no picker shows.
 */
export function instanceOptions(
  instances: readonly Pick<AgentInstance, "id" | "ordinal" | "state" | "generating">[],
  withAny: boolean,
): InstanceOption[] {
  const each = readyInstanceOptions(instances);
  if (each.length < 2) return [];
  return withAny ? [{ value: ANY_INSTANCE, label: "Any instance" }, ...each] : each;
}

/** An option for each ready instance, however many there are. */
export function readyInstanceOptions(
  instances: readonly Pick<AgentInstance, "id" | "ordinal" | "state" | "generating">[],
): InstanceOption[] {
  return instances
    .filter((instance) => instance.state === "ready")
    .map((instance) => ({
      value: instance.id,
      label: `Instance ${instanceLabel(instance.ordinal)}`,
      description: instanceStatus(instance),
    }));
}

/** The instance a pick names; undefined for Any or a pick that is no longer offered. */
export function pickedInstance(
  pick: string,
  options: readonly InstanceOption[],
): string | undefined {
  if (pick === ANY_INSTANCE) return undefined;
  return options.some((option) => option.value === pick) ? pick : undefined;
}

/** What a session's label adds for its instance: ` · #2`, nothing on the first. */
export function instanceSuffix(ordinal: number): string {
  return ordinal > 1 ? ` · ${instanceLabel(ordinal)}` : "";
}

/**
 * The path, without a leading slash, an instance's terminal and browser are served under: the
 * agent's own for its first instance, else the instance's.
 */
export function instanceViewPath(agentId: string, instanceId: string): string {
  const agent = `api/agents/${encodeURIComponent(agentId)}`;
  return instanceId === agentId ? agent : `${agent}/instances/${encodeURIComponent(instanceId)}`;
}
