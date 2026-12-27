import type { InferSelectModel } from "drizzle-orm";
import { withoutOpenBlockingIssue } from "./blocking-issues.js";
import { tableColumns } from "./columns.js";
import { RowMissing } from "./errors.js";
import { formatJsonb } from "./codecs.js";
import { type Queryable, stamp, withTransaction } from "./pg.js";
import { videoJobs, type MediaUsageMetadata } from "./schema/index.js";
import { incrementUsage } from "./usage.js";

export type VideoJobRow = InferSelectModel<typeof videoJobs>;

/** A settled job, with the instance its run generates on (null for a run written before instances). */
export type SettledVideoJob = VideoJobRow & { instance_id: string | null };

/** A video job a run's tool call started at its provider. */
export type NewVideoJob = {
  jobId: string;
  runId: string;
  agentId: string;
  model: string;
  pollingUrl: string;
  prompt: string;
  homePath: string;
  setToolCallId: string;
};

/**
 * How a job ended: with a video of `bytes` bytes in the agent's home, or with the `error` that
 * kept it from one. `usage` is what the provider reported it spent; null when it reported none.
 */
export type VideoOutcome =
  | { bytes: number; usage: MediaUsageMetadata; error: null }
  | { bytes: null; usage: MediaUsageMetadata | null; error: string };

const VIDEO_JOB_COLUMNS = tableColumns(videoJobs);

/** Records a job the provider started as its run's pending one. */
export async function insertVideoJob(db: Queryable, job: NewVideoJob, now: Date): Promise<VideoJobRow> {
  const result = await db.query<VideoJobRow>(
    `INSERT INTO video_jobs (
       id, run_id, agent_id, model, polling_url, prompt, home_path, state, set_tool_call_id, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9)
     RETURNING ${VIDEO_JOB_COLUMNS}`,
    [job.jobId, job.runId, job.agentId, job.model, job.pollingUrl, job.prompt, job.homePath, job.setToolCallId, stamp(now)],
  );
  const row = result.rows[0] ?? null;
  if (!row) {
    throw new RowMissing("video job insert failed");
  }
  return row;
}

/** How many videos the run started, and whether one of them is pending. */
export async function countRunVideoJobs(db: Queryable, runId: string): Promise<{ started: number; pending: number }> {
  const result = await db.query<{ started: number; pending: number }>(
    `SELECT count(*)::int AS started, (count(*) FILTER (WHERE state = 'pending'))::int AS pending
     FROM video_jobs WHERE run_id = $1`,
    [runId],
  );
  return result.rows[0] ?? { started: 0, pending: 0 };
}

/** The jobs their provider is still asked about, the oldest first. */
export async function listPendingVideoJobs(db: Queryable): Promise<VideoJobRow[]> {
  const result = await db.query<VideoJobRow>(
    `SELECT ${VIDEO_JOB_COLUMNS} FROM video_jobs WHERE state = 'pending' ORDER BY created_at, id`,
  );
  return result.rows;
}

/** Settles a pending job with how it ended; null when it is no longer pending. */
export async function settleVideoJob(
  db: Queryable,
  jobId: string,
  outcome: VideoOutcome,
  now: Date,
): Promise<VideoJobRow | null> {
  const result = await db.query<VideoJobRow>(
    `UPDATE video_jobs SET state = 'settled', bytes = $2, usage = $3::jsonb, error = $4, settled_at = $5
     WHERE id = $1 AND state = 'pending'
     RETURNING ${VIDEO_JOB_COLUMNS}`,
    [jobId, outcome.bytes, outcome.usage === null ? null : formatJsonb(outcome.usage), outcome.error, stamp(now)],
  );
  return result.rows[0] ?? null;
}

/** Counts one more failed download of a pending job's video; returns how many failed so far. */
export async function countVideoDownloadFailure(db: Queryable, jobId: string): Promise<number> {
  const result = await db.query<{ download_attempts: number }>(
    `UPDATE video_jobs SET download_attempts = download_attempts + 1
     WHERE id = $1 AND state = 'pending'
     RETURNING download_attempts`,
    [jobId],
  );
  return result.rows[0]?.download_attempts ?? 0;
}

/** The settled jobs whose run is still to be told, of agents no blocking issue disables, the oldest first. */
export async function listSettledVideoJobs(db: Queryable): Promise<SettledVideoJob[]> {
  const result = await db.query<SettledVideoJob>(
    `SELECT ${VIDEO_JOB_COLUMNS}, (SELECT runs.instance_id FROM runs WHERE runs.id = video_jobs.run_id) AS instance_id
     FROM video_jobs
     WHERE state = 'settled' AND ${withoutOpenBlockingIssue("video_jobs.agent_id")}
     ORDER BY settled_at, id`,
  );
  return result.rows;
}

/** Marks a settled job delivered to its run at `now`; null when it is no longer settled. */
export async function markVideoJobDelivered(db: Queryable, jobId: string, now: Date): Promise<VideoJobRow | null> {
  const result = await db.query<VideoJobRow>(
    `UPDATE video_jobs SET state = 'delivered', closed_at = $2
     WHERE id = $1 AND state = 'settled'
     RETURNING ${VIDEO_JOB_COLUMNS}`,
    [jobId, stamp(now)],
  );
  return result.rows[0] ?? null;
}

/**
 * Closes a settled job whose run takes no more turns: in one transaction, the job is dropped and
 * what its video spent is added to the usage counters. Null when it is no longer settled.
 */
export async function dropVideoJob(db: Queryable, jobId: string, now: Date): Promise<VideoJobRow | null> {
  return withTransaction(db, async (client) => {
    const result = await client.query<VideoJobRow>(
      `UPDATE video_jobs SET state = 'dropped', closed_at = $2
       WHERE id = $1 AND state = 'settled'
       RETURNING ${VIDEO_JOB_COLUMNS}`,
      [jobId, stamp(now)],
    );
    const row = result.rows[0] ?? null;
    if (row?.usage) {
      await incrementUsage(client, row.run_id, { video_usage: row.usage }, now);
    }
    return row;
  });
}
