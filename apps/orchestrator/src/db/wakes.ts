import type { InferSelectModel } from "drizzle-orm";
import { withoutOpenBlockingIssue } from "./blocking-issues.js";
import { tableColumns } from "./columns.js";
import { RowMissing } from "./errors.js";
import { type Queryable, stamp, withTransaction } from "./pg.js";
import { runWakes } from "./schema/index.js";

export type RunWakeRow = InferSelectModel<typeof runWakes>;

/** Why a wake-up was cancelled: another replaced it, the agent, the operator, or the run's limit. */
export type RunWakeCancelReason = NonNullable<RunWakeRow["cancel_reason"]>;

/** A wake-up a run's tool call sets: the run it wakes, and when it is due. */
export type NewRunWake = {
  wakeId: string;
  runId: string;
  agentId: string;
  dueAt: Date;
  message: string | null;
  setToolCallId: string;
};

/** A wake-up just set, and the pending one it replaced; null when the run had none. */
export type RunWakeReplacement = { wake: RunWakeRow; replaced: RunWakeRow | null };

const RUN_WAKE_COLUMNS = tableColumns(runWakes);

/**
 * Sets `wake` as its run's pending wake-up. In one transaction, the run's pending wake-up, when
 * it has one, is cancelled as `replaced`. The run's row is locked first, so two sets on one run
 * take turns.
 */
export async function setRunWake(
  db: Queryable,
  wake: NewRunWake,
  now: Date,
): Promise<RunWakeReplacement> {
  return withTransaction(db, async (client) => {
    await client.query(`SELECT id FROM runs WHERE id = $1 FOR UPDATE`, [wake.runId]);
    const replaced = await cancelRunWake(client, wake.runId, "replaced");
    const result = await client.query<RunWakeRow>(
      `INSERT INTO run_wakes (
         id, run_id, agent_id, due_at, message, state, set_tool_call_id, created_at
       ) VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7)
       RETURNING ${RUN_WAKE_COLUMNS}`,
      [
        wake.wakeId,
        wake.runId,
        wake.agentId,
        stamp(wake.dueAt),
        wake.message,
        wake.setToolCallId,
        stamp(now),
      ],
    );
    const row = result.rows[0] ?? null;
    if (!row) {
      throw new RowMissing("run wake insert failed");
    }
    return { wake: row, replaced };
  });
}

/** Cancels the run's pending wake-up for `reason`; null when the run has none. */
export async function cancelRunWake(
  db: Queryable,
  runId: string,
  reason: RunWakeCancelReason,
): Promise<RunWakeRow | null> {
  const result = await db.query<RunWakeRow>(
    `UPDATE run_wakes SET state = 'cancelled', cancel_reason = $2
     WHERE run_id = $1 AND state = 'pending'
     RETURNING ${RUN_WAKE_COLUMNS}`,
    [runId, reason],
  );
  return result.rows[0] ?? null;
}

/** The run's pending wake-up; null when it has none. */
export async function getPendingRunWake(db: Queryable, runId: string): Promise<RunWakeRow | null> {
  const result = await db.query<RunWakeRow>(
    `SELECT ${RUN_WAKE_COLUMNS} FROM run_wakes WHERE run_id = $1 AND state = 'pending'`,
    [runId],
  );
  return result.rows[0] ?? null;
}

/** A due wake-up, with the instance its run generates on (null for a run written before instances). */
export type DueRunWake = RunWakeRow & { instance_id: string | null };

/** The pending wake-ups due at or before `now` whose agent no blocking issue disables, the earliest first. */
export async function listDueRunWakes(db: Queryable, now: Date): Promise<DueRunWake[]> {
  const result = await db.query<DueRunWake>(
    `SELECT ${RUN_WAKE_COLUMNS}, (SELECT runs.instance_id FROM runs WHERE runs.id = run_wakes.run_id) AS instance_id
     FROM run_wakes
     WHERE state = 'pending' AND due_at <= $1
       AND ${withoutOpenBlockingIssue("run_wakes.agent_id")}
     ORDER BY due_at, id`,
    [stamp(now)],
  );
  return result.rows;
}

/** Marks a pending wake-up fired at `now`; null when it is no longer pending. */
export async function markRunWakeFired(
  db: Queryable,
  wakeId: string,
  now: Date,
): Promise<RunWakeRow | null> {
  const result = await db.query<RunWakeRow>(
    `UPDATE run_wakes SET state = 'fired', fired_at = $2
     WHERE id = $1 AND state = 'pending'
     RETURNING ${RUN_WAKE_COLUMNS}`,
    [wakeId, stamp(now)],
  );
  return result.rows[0] ?? null;
}

/** How many of the run's wake-ups fired. */
export async function countFiredRunWakes(db: Queryable, runId: string): Promise<number> {
  const result = await db.query<{ fired: number }>(
    `SELECT count(*)::int AS fired FROM run_wakes WHERE run_id = $1 AND state = 'fired'`,
    [runId],
  );
  return result.rows[0]?.fired ?? 0;
}
