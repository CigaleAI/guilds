import { claimCleanup, finishCleanup, type CleanupTarget } from "../db/machine-cleanup.js";
import type { Queryable } from "../db/pg.js";
import { writeLog } from "../observability/log.js";

type Executor = { deleteMachine(target: CleanupTarget): Promise<void> };

/** A worker can repeat a deletion after a crash. Only a confirmed cleanup retires its job. */
export async function processCleanup(db: Queryable, worker: Executor, machineId?: string): Promise<boolean> {
  const job = await claimCleanup(db, machineId);
  if (!job) return false;
  try {
    await worker.deleteMachine(job.target);
  } catch {
    writeLog("warn", "machine cleanup deferred", { machine_id: job.target.machineId, operation: "machine.delete" });
    await finishCleanup(db, job.target.machineId, job.attempt, false);
    return true;
  }
  await finishCleanup(db, job.target.machineId, job.attempt, true);
  return true;
}

/** One bounded batch at a time, starting on boot. A crash leaves a lease for the next process. */
export function startCleanup(db: Queryable, worker: Executor): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  async function drain(): Promise<boolean> {
    try {
      for (let count = 0; count < 32 && !stopped; count++) {
        if (!(await processCleanup(db, worker))) break;
      }
      return true;
    } catch (error) {
      writeLog("warn", "cannot process machine cleanup", { operation: "machine.delete" }, error);
      return false;
    } finally {
      if (!stopped) timer = setTimeout(() => { running = drain(); }, 30_000).unref();
    }
  }
  let running = drain();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
