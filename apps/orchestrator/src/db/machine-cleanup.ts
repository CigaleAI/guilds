import type { InferSelectModel } from "drizzle-orm";

import type { Queryable } from "./pg.js";
import type { machineCleanup } from "./schema/index.js";

export type CleanupTarget = {
  machineId: string;
  orgId: string;
  hostId: string;
  generation: string;
  volume: string;
};

type CleanupRow = InferSelectModel<typeof machineCleanup>;

/** Called under the machine lock, before any cascading deletion of its placement. */
export async function enqueueCleanup(db: Queryable, target: CleanupTarget): Promise<void> {
  await db.query(
    `INSERT INTO machine_cleanup(machine_id, org_id, host_id, generation, volume)
     VALUES ($1, $2, $3, $4, $5)`,
    [target.machineId, target.orgId, target.hostId, target.generation, target.volume],
  );
}

export async function pendingCleanupIds(db: Queryable): Promise<Set<string>> {
  const result = await db.query<{ machine_id: string }>("SELECT machine_id FROM machine_cleanup");
  return new Set(result.rows.map((row) => row.machine_id));
}

/** The attempt number fences a late completion after a lease expires. */
export async function claimCleanup(db: Queryable, machineId?: string): Promise<{ target: CleanupTarget; attempt: number } | null> {
  const result = await db.query<CleanupRow>(
    `UPDATE machine_cleanup c SET attempts = attempts + 1, retry_at = now() + interval '5 minutes'
     WHERE c.machine_id = (
       SELECT q.machine_id FROM machine_cleanup q
       WHERE q.retry_at <= now() AND ($1::text IS NULL OR q.machine_id = $1)
         AND NOT EXISTS (SELECT FROM machines m WHERE m.id = q.machine_id)
       ORDER BY q.retry_at, q.machine_id LIMIT 1 FOR UPDATE SKIP LOCKED
     ) RETURNING c.*`, [machineId ?? null],
  );
  const row = result.rows[0];
  if (!row) return null;
  const target: CleanupTarget = {
    machineId: row.machine_id, orgId: row.org_id, hostId: row.host_id,
    generation: row.generation, volume: row.volume,
  };
  return { target, attempt: row.attempts };
}

export async function finishCleanup(db: Queryable, machineId: string, attempt: number, done: boolean): Promise<void> {
  await db.query(done
    ? "DELETE FROM machine_cleanup WHERE machine_id = $1 AND attempts = $2"
    : `UPDATE machine_cleanup SET retry_at = now() + interval '30 seconds' * LEAST(attempts, 20)
       WHERE machine_id = $1 AND attempts = $2`, [machineId, attempt]);
}
