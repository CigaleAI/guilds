import type { Queryable } from "../db/pg.js";
import { PolicyError } from "../policy/index.js";

/** A provider's stable placement identity and the machines eligible there. */
export type ExecutionTarget = { orgId: string; id: string; machineIds: readonly string[] };

export type TargetScope = {
  orgId: string;
  guildId?: string | null | undefined;
  machineId?: string | null | undefined;
  requested?: string | undefined;
};

type TargetWrite = { kind: "guild" | "machine"; id: string };

/** A preview is read-only. A write resolves under lock and records placement on the same connection. */
export type ExecutionTargets = {
  resolve(db: Queryable, scope: TargetScope, mode: "preview" | "write"): Promise<ExecutionTarget | null>;
  bind(db: Queryable, target: ExecutionTarget, resource: TargetWrite): Promise<void>;
};

/** Only an installation without a provider can use unpartitioned placement. */
export async function resolveTarget(
  db: Queryable,
  provider: ExecutionTargets | undefined,
  scope: TargetScope,
  mode: "preview" | "write",
): Promise<ExecutionTarget | undefined> {
  if (!provider) {
    if (scope.requested !== undefined) throw new PolicyError(422, "execution targets are unavailable");
    return undefined;
  }
  const target = await provider.resolve(db, scope, mode);
  if (!target?.id.trim() || target.orgId !== scope.orgId ||
      (scope.requested !== undefined && scope.requested !== target.id) ||
      (scope.machineId != null && !target.machineIds.includes(scope.machineId))) {
    throw new PolicyError(409, "no matching execution target");
  }
  return target;
}

/** Intersect the provider's machine set with core's organisation-scoped rows. */
export function eligibleMachines<T extends { id: string }>(rows: T[], target?: ExecutionTarget): T[] {
  if (!target) return rows;
  const ids = new Set(target.machineIds);
  return rows.filter((row) => ids.has(row.id));
}
