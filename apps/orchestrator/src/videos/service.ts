import { getAgent } from "../db/agents.js";
import { bindQuery, type Queryable } from "../db/pg.js";
import { countRunVideoJobs, insertVideoJob, type VideoJobRow } from "../db/videos.js";
import { newId } from "../lib/ids.js";
import { resolveModelCredentials, type ModelCredentialsProvider } from "../llm/credentials.js";
import { startVideo, type VideoRequest } from "../llm/videos.js";
import type { ToolRun } from "../toolbox/types.js";
import { MAX_RUN_VIDEOS, VideoError, videoHomePath } from "./rules.js";

/** How long a provider may take to accept a video job. */
const START_TIMEOUT_MS = 120_000;

/** The db/ functions a video call reads its agent and records its job through, on `db`. */
function videosDatabase(db: Queryable) {
  return {
    getAgent: bindQuery(db, getAgent),
    countRunVideoJobs: bindQuery(db, countRunVideoJobs),
    insertVideoJob: bindQuery(db, insertVideoJob),
  };
}

export type VideosDatabase = ReturnType<typeof videosDatabase>;

/** What video calls run with: the agents and jobs, the organisations' model keys, and the fetch their provider is called through. */
export type VideoServiceDeps = {
  db: VideosDatabase;
  credentials: ModelCredentialsProvider;
  fetch: typeof fetch;
};

/** The video a tool call asks for: the clip, where it lands in the home, and the call. */
export type VideoAsk = {
  clip: Omit<VideoRequest, "model">;
  /** The destination the agent named; null for the default. */
  homePath: string | null;
  toolCallId: string;
};

/**
 * Starts the videos `video_generate` calls ask for: each a job on the agent's video model, with
 * the credentials of that model's provider for the agent's organisation. The job is recorded as
 * its run's pending one; the loop's ticker lands its video and tells the run.
 */
export class VideoService {
  constructor(private readonly deps: VideoServiceDeps) {}

  /**
   * Starts one video for the run's agent. Refused with `VideoError`, the provider not asked,
   * when the agent has no video model, the clip is longer than its `max_video_seconds`, the run
   * has a video pending, or the run started as many as it may.
   */
  async start(run: ToolRun, ask: VideoAsk): Promise<VideoJobRow> {
    const { db } = this.deps;
    const agent = await db.getAgent(run.agent_id, run.instance_id);
    const model = agent?.config.video_model ?? null;
    if (agent === null || model === null) {
      throw new VideoError("video_generate needs a video model in the agent's settings");
    }
    const longest = agent.config.max_video_seconds;
    if (ask.clip.seconds === null || ask.clip.seconds > longest) {
      throw new VideoError(`seconds must be at most ${longest}, the agent's max_video_seconds`);
    }
    const jobs = await db.countRunVideoJobs(run.run_id);
    if (jobs.pending > 0) {
      throw new VideoError("this run has a video being made; it is told when that one is ready");
    }
    if (jobs.started >= MAX_RUN_VIDEOS) {
      throw new VideoError(`this run started the ${MAX_RUN_VIDEOS} videos it may`);
    }
    const jobId = newId("vid");
    const homePath = videoHomePath(run.agent_home, ask.homePath, jobId);
    const credentials = await resolveModelCredentials(this.deps.credentials, agent.org_id ?? "", model, { kind: "video", phase: "start", model, jobId });
    const timeout = AbortSignal.timeout(START_TIMEOUT_MS);
    const signal = run.cancel_event ? AbortSignal.any([run.cancel_event.signal, timeout]) : timeout;
    const started = await startVideo({ ...ask.clip, model }, credentials, signal, this.deps.fetch);
    return db.insertVideoJob(
      {
        jobId,
        runId: run.run_id,
        agentId: run.agent_id,
        model,
        pollingUrl: started.pollingUrl,
        prompt: ask.clip.prompt,
        homePath,
        setToolCallId: ask.toolCallId,
      },
      new Date(),
    );
  }
}

/** The video calls of the agents on `db`, with model keys from `credentials`. */
export function videoService(db: Queryable, credentials: ModelCredentialsProvider): VideoService {
  return new VideoService({ db: videosDatabase(db), credentials, fetch });
}
