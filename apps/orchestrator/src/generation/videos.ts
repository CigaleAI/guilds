import { PolicyError } from "../policy/index.js";
import { primaryInstanceId } from "../lib/instance-ids.js";
import { getAgent, type AgentRow } from "../db/agents.js";
import { RowMissing } from "../db/errors.js";
import {
  bindQuery,
  bindTransaction,
  type BoundQuery,
  type Queryable,
  type Transaction,
} from "../db/pg.js";
import { getRun, insertMessage, nextGeneration, nextSeq, reopenForWake, type RunRow } from "../db/runs.js";
import {
  countVideoDownloadFailure,
  dropVideoJob,
  listPendingVideoJobs,
  listSettledVideoJobs,
  markVideoJobDelivered,
  settleVideoJob,
  type VideoJobRow,
  type VideoOutcome,
} from "../db/videos.js";
import type { MediaUsageMetadata } from "../db/schema/index.js";
import { agentHome, writeAgentFile, type WorkspaceDir } from "../lib/agent-file.js";
import {
  reportModelUsage,
  resolveModelCredentials,
  type ModelCredentials,
  type ModelCredentialsProvider,
} from "../llm/credentials.js";
import { downloadVideo, pollVideo } from "../llm/videos.js";
import { errorMessage } from "../observability/log.js";
import {
  VIDEO_DOWNLOAD_ATTEMPTS,
  VIDEO_JOB_MAX_AGE_MS,
  VIDEO_MAX_BYTES,
  videoUserMessage,
} from "../videos/rules.js";
import type { ActiveGenerations } from "./active-generations.js";
import { terminalCapOf } from "./caps.js";
import { AgentDisabledError, ConflictError, logOperationFailure, type OperationFailure } from "./errors.js";
import type { RunEventBus } from "./events.js";
import type { AgentMachines } from "./machines.js";
import type { GenerationStarter } from "./runs.js";

/** How long the provider may take to say where a job stands. */
const POLL_TIMEOUT_MS = 30_000;

/** How long a made video's download may take. */
const DOWNLOAD_TIMEOUT_MS = 300_000;

/** The db/ functions a settled job is delivered to its run through in one transaction, on `db`. */
function videoDeliveryQueries(db: Queryable) {
  return {
    markVideoJobDelivered: bindQuery(db, markVideoJobDelivered),
    reopenForWake: bindQuery(db, reopenForWake),
    nextGeneration: bindQuery(db, nextGeneration),
    nextSeq: bindQuery(db, nextSeq),
    insertMessage: bindQuery(db, insertMessage),
  };
}

export type VideoDeliveryQueries = ReturnType<typeof videoDeliveryQueries>;

/** The db/ functions the video jobs of a loop's runs are settled and delivered through. */
export type RunVideosDatabase = {
  getAgent: BoundQuery<typeof getAgent>;
  getRun: BoundQuery<typeof getRun>;
  listPendingVideoJobs: BoundQuery<typeof listPendingVideoJobs>;
  listSettledVideoJobs: BoundQuery<typeof listSettledVideoJobs>;
  settleVideoJob: BoundQuery<typeof settleVideoJob>;
  countVideoDownloadFailure: BoundQuery<typeof countVideoDownloadFailure>;
  dropVideoJob: BoundQuery<typeof dropVideoJob>;
  videoDelivery: Transaction<VideoDeliveryQueries>;
};

/** The db/ functions the video jobs of a loop's runs are settled and delivered through, on `db`. */
export function runVideosDatabase(db: Queryable): RunVideosDatabase {
  return {
    getAgent: bindQuery(db, getAgent),
    getRun: bindQuery(db, getRun),
    listPendingVideoJobs: bindQuery(db, listPendingVideoJobs),
    listSettledVideoJobs: bindQuery(db, listSettledVideoJobs),
    settleVideoJob: bindQuery(db, settleVideoJob),
    countVideoDownloadFailure: bindQuery(db, countVideoDownloadFailure),
    dropVideoJob: bindQuery(db, dropVideoJob),
    videoDelivery: bindTransaction(db, videoDeliveryQueries),
  };
}

/** What video jobs are settled and delivered with, built once by the loop. */
export type RunVideosServices = {
  db: RunVideosDatabase;
  credentials: ModelCredentialsProvider;
  events: Pick<RunEventBus, "publishCommitted">;
  generations: Pick<ActiveGenerations, "isInstanceBusy" | "withLifecycle">;
  machines: Pick<AgentMachines, "agentWorkspace">;
  starter: Pick<GenerationStarter, "beginGeneration" | "endGeneration" | "generateInBackground">;
  fetch: typeof fetch;
};

/** A job, its agent, and the credentials its provider is asked with. */
type AskedJob = { job: VideoJobRow; agent: AgentRow; credentials: ModelCredentials };

/**
 * Follows the video jobs of a loop's runs. Each tick asks the provider where every pending job
 * stands: a made video is downloaded into its agent's home and its job settled, and a job that
 * failed, or that the provider kept too long, is settled without one. Each settled job whose
 * agent is free then opens the next generation of its run with a Video message, reopening a run
 * that reached its conclusion; a run that ended on a cap a resume cannot lift takes no turn, and
 * its job is dropped with its cost counted.
 */
export class RunVideos {
  constructor(private readonly services: RunVideosServices) {}

  /** Settles the pending jobs that ended, then delivers the settled ones; a job that fails either step is logged and tried at the next tick. */
  async tick(now?: Date): Promise<void> {
    const { db, generations } = this.services;
    for (const job of await db.listPendingVideoJobs()) {
      logOperationFailure(await this.orFailure(job, "video.settle", () => this.settle(job, now ?? new Date())));
    }
    for (const job of await db.listSettledVideoJobs()) {
      if (!generations.isInstanceBusy({ agentId: job.agent_id, instanceId: job.instance_id ?? primaryInstanceId(job.agent_id) })) {
        logOperationFailure(await this.orFailure(job, "video.deliver", () => this.deliver(job)));
      }
    }
  }

  private async orFailure(job: VideoJobRow, operation: string, work: () => Promise<void>): Promise<OperationFailure | null> {
    try {
      await work();
      return null;
    } catch (error) {
      return {
        message: `${operation} failed`,
        fields: { run_id: job.run_id, agent_id: job.agent_id, operation },
        error,
      };
    }
  }

  /**
   * Asks the provider where the job stands and settles it when it ended. A job the provider
   * cannot be asked about, or still works on, stays pending until it is older than a job may be.
   */
  private async settle(job: VideoJobRow, now: Date): Promise<void> {
    const { db } = this.services;
    const agent = await db.getAgent(job.agent_id);
    if (agent === null) {
      return;
    }
    const outcome = await this.outcomeOf(job, agent, now);
    if (outcome !== null) {
      await db.settleVideoJob(job.id, outcome, now);
    }
  }

  /** How the job ended; null while it stays pending. */
  private async outcomeOf(job: VideoJobRow, agent: AgentRow, now: Date): Promise<VideoOutcome | null> {
    const expired = now.getTime() - Date.parse(job.created_at) > VIDEO_JOB_MAX_AGE_MS;
    let asked: AskedJob;
    let standing: Awaited<ReturnType<typeof pollVideo>>;
    try {
      asked = { job, agent, credentials: await resolveModelCredentials(this.services.credentials, agent.org_id ?? "", job.model, {
        kind: "video", phase: "poll", model: job.model, jobId: job.id,
      }) };
      standing = await pollVideo(
        { model: job.model, pollingUrl: job.polling_url },
        asked.credentials,
        AbortSignal.timeout(POLL_TIMEOUT_MS),
        this.services.fetch,
      );
    } catch (error) {
      if (expired) {
        return { bytes: null, usage: null, error: `the video was given up: ${errorMessage(error)}` };
      }
      throw error;
    }
    if (standing.status === "failed") {
      return { bytes: null, usage: null, error: standing.reason };
    }
    if (standing.status === "working") {
      return expired ? { bytes: null, usage: null, error: "the provider did not finish the video in time" } : null;
    }
    return this.landed(asked, standing.contentUrl, standing.usage);
  }

  /**
   * Downloads the made video into the agent's home and reports what it spent. A download or a
   * write that fails is tried again at the next tick, and gives the job up, its cost kept, once
   * it failed as often as it may.
   */
  private async landed(asked: AskedJob, contentUrl: string, usage: MediaUsageMetadata): Promise<VideoOutcome | null> {
    const { job, agent, credentials } = asked;
    let bytes: number;
    try {
      const video = await downloadVideo(
        { model: job.model, contentUrl, maxBytes: VIDEO_MAX_BYTES },
        credentials,
        AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        this.services.fetch,
      );
      // The write takes the agent's lifecycle lock shared, so it never lands in a home that is moving,
      // and finds the run's instance where it is now, under that lock.
      await this.services.generations.withLifecycle(agent.id, "shared", async () =>
        writeAgentFile(await this.runHome(job), job.home_path, video.bytes),
      );
      bytes = video.bytes.length;
    } catch (error) {
      const failed = await this.services.db.countVideoDownloadFailure(job.id);
      if (failed < VIDEO_DOWNLOAD_ATTEMPTS) {
        throw error;
      }
      await this.report(asked, usage);
      return { bytes: null, usage, error: `the video was made but could not be saved: ${errorMessage(error)}` };
    }
    await this.report(asked, usage);
    return { bytes, usage, error: null };
  }

  /** The home of the instance the job's run works from, on the machine it is on now; the primary's for a run written before instances. */
  private async runHome(job: VideoJobRow): Promise<WorkspaceDir> {
    const { db, machines } = this.services;
    const run = await db.getRun(job.run_id);
    if (run === null) throw new RowMissing("the video's run is gone");
    return machines.agentWorkspace(await db.getAgent(job.agent_id, run.instance_id));
  }

  private async report({ job, credentials }: AskedJob, usage: MediaUsageMetadata): Promise<void> {
    await reportModelUsage(credentials, {
      run_id: job.run_id,
      model: job.model,
      usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cache_read_tokens: 0 },
      cost_usd: usage.cost_usd,
      cost_source: usage.cost_source,
    });
  }

  /**
   * Tells the job's run: its generation admitted, the Video message appended, and the generation
   * started in the background. A run on a terminal cap has the job dropped instead; one whose
   * agent is busy or disabled keeps it settled.
   */
  private async deliver(job: VideoJobRow): Promise<void> {
    const { db, starter } = this.services;
    const run = await db.getRun(job.run_id);
    if (run === null) {
      return;
    }
    if (terminalCapOf(run) !== null) {
      await db.dropVideoJob(job.id, new Date());
      return;
    }
    try {
      await starter.beginGeneration(run.id, run.agent_id, run.instance_id ?? undefined);
    } catch (error) {
      if (error instanceof ConflictError || error instanceof AgentDisabledError || error instanceof PolicyError) {
        return;
      }
      throw error;
    }
    let generation: number | null;
    try {
      generation = await this.appendVideo(run, job.id, new Date());
    } catch (error) {
      starter.endGeneration(run.id);
      throw error;
    }
    if (generation === null) {
      starter.endGeneration(run.id);
      return;
    }
    starter.generateInBackground(run.id, generation);
  }

  /**
   * In one transaction: marks the job delivered, reopens the run when it is completed, and
   * appends the Video message as the run's next generation, which counts what the video spent;
   * once committed, the message is published to the run's subscribers. Returns that generation;
   * null when the job was no longer settled, and nothing is appended.
   */
  private async appendVideo(run: RunRow, jobId: string, now: Date): Promise<number | null> {
    const appended = await this.services.db.videoDelivery(async (tx) => {
      const delivered = await tx.markVideoJobDelivered(jobId, now);
      if (delivered === null) {
        return null;
      }
      const generation = await tx.nextGeneration(run.id);
      const reopened = await tx.reopenForWake(run.id, generation, now);
      const [payload, metadata] = videoUserMessage(delivered, agentHome(run.instance_id ?? primaryInstanceId(run.agent_id)), generation, reopened);
      const message = await tx.insertMessage(
        { runId: run.id, seq: await tx.nextSeq(run.id), payload, metadata },
        now,
      );
      return { generation, message };
    });
    if (appended === null) {
      return null;
    }
    await this.services.events.publishCommitted(appended.message);
    return appended.generation;
  }
}
