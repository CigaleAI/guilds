import { Type } from "typebox";
import { sniffImage } from "../attachments/sniff.js";
import { readAgentFile } from "../lib/agent-file.js";
import { VIDEO_FOLDER, VIDEO_TOOL } from "../videos/rules.js";
import { ToolArgumentError, ToolUnavailableError } from "./errors.js";
import { homeFile, workspace } from "./file.js";
import { nativeTool, type ToolRun } from "./types.js";

/** The most images one call works from, beside its frames. */
const MAX_REFERENCES = 8;

/** The largest image a call works from, in bytes. */
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** An image of the agent's home as the `data:` URL of its bytes; refused when it is not a JPEG, PNG, GIF, or WebP image. */
async function imageUrl(run: ToolRun, homePath: string): Promise<string> {
  const read = await homeFile(readAgentFile(workspace(run), homePath, IMAGE_MAX_BYTES));
  return `data:${sniffImage(read.bytes).mime};base64,${read.bytes.toString("base64")}`;
}

async function optionalImageUrl(run: ToolRun, homePath: string | undefined): Promise<string | null> {
  return homePath?.trim() ? imageUrl(run, homePath) : null;
}

export const videoGenerate = nativeTool({
  name: VIDEO_TOOL,
  description:
    "Ask your video model for a video from a prompt, optionally opening on first_frame, closing on " +
    "last_frame, or worked from the images in references, all images of your home; an image attached " +
    "to a message is there at the path its message names. Making a video " +
    "takes from half a minute to several minutes, so this call only starts it: the result is the " +
    "video's id and the home_path it will land at. When it is ready, this run takes one more turn " +
    "that opens with a Video message saying where it is and what it cost, or why it failed. Finish " +
    "your other work and end your turn; do not wait or poll. A run has one video being made at a " +
    "time. You do not see the video. To hand it to others, share it with file_put once it is ready and " +
    "link the display path it returns; nobody else opens a path in your home. " +
    "A video costs far more than an image: ask for the shortest clip and lowest resolution that do the job.",
  summary: "Start a video on your video model; you are told when it lands in your home.",
  parameters: Type.Object({
    prompt: Type.String({ description: "what the video shows" }),
    seconds: Type.Integer({
      minimum: 1,
      description: "length of the clip in seconds, one your model supports, at most your max_video_seconds",
    }),
    home_path: Type.Optional(
      Type.String({ description: `destination in your home; default ${VIDEO_FOLDER}/<video id>.mp4` }),
    ),
    aspect_ratio: Type.Optional(Type.String({ description: "such as 16:9, 9:16, or 1:1; default the model's own" })),
    resolution: Type.Optional(Type.String({ description: "such as 480p, 720p, or 1080p; default the model's own" })),
    audio: Type.Optional(Type.Boolean({ description: "whether the clip has sound, on models that make it; default the model's own" })),
    first_frame: Type.Optional(Type.String({ description: "image of your home the clip opens on" })),
    last_frame: Type.Optional(Type.String({ description: "image of your home the clip closes on" })),
    references: Type.Optional(
      Type.Array(Type.String(), {
        maxItems: MAX_REFERENCES,
        description: "JPEG, PNG, GIF, or WebP images of your home to work from, each relative to it or absolute under it",
      }),
    ),
  }),
  async handler(services, run, _hooks, call) {
    if (services.videos === null) {
      throw new ToolUnavailableError("video generation is not available on this server");
    }
    const args = call.arguments;
    const prompt = args.prompt.trim();
    if (!prompt) {
      throw new ToolArgumentError("prompt must be a non-empty string");
    }
    const job = await services.videos.start(run, {
      clip: {
        prompt,
        seconds: args.seconds,
        aspectRatio: args.aspect_ratio?.trim() || null,
        resolution: args.resolution?.trim() || null,
        audio: args.audio ?? null,
        firstFrame: await optionalImageUrl(run, args.first_frame),
        lastFrame: await optionalImageUrl(run, args.last_frame),
        references: await Promise.all((args.references ?? []).map((homePath) => imageUrl(run, homePath))),
      },
      homePath: args.home_path ?? null,
      toolCallId: call.id,
    });
    return JSON.stringify({
      video_id: job.id,
      status: "pending",
      home_path: `${run.agent_home}/${job.home_path}`,
    });
  },
});
