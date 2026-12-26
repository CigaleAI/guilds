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
 * The order work tries the instances in: the `ready` ones, eligible first then ineligible, each
 * lowest ordinal first. An ineligible one taking work fails as a lone instance would, so the
 * operator sees why.
 */
export function dispatchOrder<T extends DispatchInstance>(
  instances: readonly T[],
  config: Pick<AgentConfig, "model" | "harness">,
): T[] {
  const ready = byOrdinal(instances).filter((instance) => instance.state === "ready");
  return [
    ...ready.filter((instance) => isEligible(instance, config)),
    ...ready.filter((instance) => !isEligible(instance, config)),
  ];
}

/** The instance work goes to: the first available one in dispatch order; null when none is available. */
export function firstEligible(
  instances: readonly DispatchInstance[],
  config: Pick<AgentConfig, "model" | "harness">,
  isAvailable: (instanceId: string) => boolean,
): string | null {
  return dispatchOrder(instances, config).find((instance) => isAvailable(instance.id))?.id ?? null;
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

function byOrdinal<T extends DispatchInstance>(instances: readonly T[]): T[] {
  return [...instances].sort((a, b) => a.ordinal - b.ordinal);
}
