import type { InstanceRow } from "../db/instances.js";
import type { AgentConfig } from "../db/schema/agents.js";
import { countsAsSubscriptionAgent } from "../policy/index.js";

/** An instance as dispatch reads it: its seat, order, state, and the logins last found in its home. */
export type DispatchInstance = Pick<InstanceRow, "id" | "ordinal" | "state" | "harness_logins">;

/**
 * Whether the instance is not known to be unusable for the agent's work: a subscription agent's
 * instance is passed over while its last harness check found no login in its home.
 */
export function isEligible(instance: DispatchInstance, config: Pick<AgentConfig, "model" | "harness">): boolean {
  if (!countsAsSubscriptionAgent(config)) {
    return true;
  }
  return config.harness === null || instance.harness_logins[config.harness] !== undefined;
}

/**
 * The instance work goes to: the first eligible available one, lowest ordinal first, else the
 * first available one, which then fails as a lone instance would so the operator sees why. Null
 * when no instance is available.
 */
export function firstEligible(
  instances: readonly DispatchInstance[],
  config: Pick<AgentConfig, "model" | "harness">,
  isAvailable: (instanceId: string) => boolean,
): string | null {
  const available = byOrdinal(instances).filter((instance) => instance.state === "ready" && isAvailable(instance.id));
  return (available.find((instance) => isEligible(instance, config)) ?? available[0])?.id ?? null;
}

/**
 * The instance a direct run opened with no message goes to: the `ready` one with the fewest
 * active runs, lowest ordinal first. It takes no generation slot, so a claimed one may be picked.
 */
export function leastLoaded(
  instances: readonly DispatchInstance[],
  activeRuns: (instanceId: string) => number,
): string | null {
  let best: DispatchInstance | null = null;
  for (const instance of byOrdinal(instances)) {
    if (instance.state === "ready" && (best === null || activeRuns(instance.id) < activeRuns(best.id))) {
      best = instance;
    }
  }
  return best?.id ?? null;
}

function byOrdinal(instances: readonly DispatchInstance[]): DispatchInstance[] {
  return [...instances].sort((a, b) => a.ordinal - b.ordinal);
}
