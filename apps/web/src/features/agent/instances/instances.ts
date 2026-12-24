import type { AgentInstance, Harness } from "../../../api/types/agents";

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

/** `2 of 3 running` on an agent with several instances; null with one. */
export function runningSummary(
  instances: readonly Pick<AgentInstance, "generating">[],
): string | null {
  if (instances.length < 2) return null;
  return `${instances.filter((instance) => instance.generating).length} of ${instances.length} running`;
}
