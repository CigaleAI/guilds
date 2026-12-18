import path from "node:path";
import { iso } from "../db/views.js";
import type { UserMessage } from "../db/schema/index.js";
import type { MediaUsageMetadata } from "../db/schema/index.js";
import type { VideoJobRow } from "../db/videos.js";

/** The tool that asks the agent's video model for a video, which lands in the agent's home once made. */
export const VIDEO_TOOL = "video_generate";

/** Where a video lands when the agent names no destination: `videos/<job id>.mp4` in its home. */
export const VIDEO_FOLDER = "videos";

/** The most videos one run starts. */
export const MAX_RUN_VIDEOS = 10;

/** The largest video a home takes, in bytes. */
export const VIDEO_MAX_BYTES = 256 * 1024 * 1024;

/** How long a provider may work on a video before its job is given up, in milliseconds. */
export const VIDEO_JOB_MAX_AGE_MS = 2 * 60 * 60 * 1000;

/** How many times a made video's download into the home is tried before its job is given up. */
export const VIDEO_DOWNLOAD_ATTEMPTS = 5;

const VIDEO_PREFIX = "Video: ";

/** A video was refused before its provider was asked, or its job ended without one. */
export class VideoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VideoError";
  }
}

/**
 * Where a video lands in the home `home`, relative to it: the path the agent named, absolute
 * under its home or relative to it, or `videos/<job id>.mp4`. A path outside the home is refused.
 */
export function videoHomePath(home: string, named: string | null, jobId: string): string {
  const asked = named?.trim() || `${VIDEO_FOLDER}/${jobId}.mp4`;
  const relative = path.posix.relative(home, path.posix.resolve(home, asked));
  if (!relative || relative === ".." || relative.startsWith("../")) {
    throw new VideoError(`home_path must be a file under ${home}`);
  }
  return relative;
}

/** The metadata of the user message a settled job opens its run's next generation with. */
export type VideoMessageMetadata = {
  generation: number;
  source: "video";
  video_id: string;
  reopened_run: boolean;
  video_usage?: MediaUsageMetadata;
};

/**
 * The user message a settled job opens generation `generation` with: the video's place in the
 * home `home` and its size, or why there is none, with what it cost and what was asked.
 * `reopenedRun` records that the job reopened a completed run, which completes again when the
 * generation ends.
 */
export function videoUserMessage(
  job: VideoJobRow,
  home: string,
  generation: number,
  reopenedRun: boolean,
): [UserMessage, VideoMessageMetadata] {
  const made = job.error === null;
  const info = {
    id: job.id,
    status: made ? "ready" : "failed",
    ...(made ? { home_path: `${home}/${job.home_path}`, bytes: job.bytes } : { error: job.error }),
    cost_usd: job.usage?.cost_usd ?? null,
    prompt: job.prompt,
    asked_at: iso(job.created_at),
  };
  return [
    { role: "user", content: `${VIDEO_PREFIX}${JSON.stringify(info, null, 2)}` },
    {
      generation,
      source: "video",
      video_id: job.id,
      reopened_run: reopenedRun,
      ...(job.usage === null ? {} : { video_usage: job.usage }),
    },
  ];
}
