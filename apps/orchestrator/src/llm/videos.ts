import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { MediaUsageMetadata } from "../db/schema/index.js";
import { keepMatching } from "../lib/decode.js";
import { isObjectNode } from "../lib/json.js";
import { MODEL_USER_AGENT, providerForModel, redactApiKey, type ModelEndpoint } from "./completion.js";
import { jsonBody, MediaError, mediaUrl, refusalOf } from "./media.js";
import type { ProviderDef } from "./providers.js";

// A provider's Videos API, as OpenRouter serves it: `POST {base}/videos` starts a job that makes
// one video, the job's polling address answers where it stands, and a completed job names the
// addresses its video is downloaded from with the key.

/** A video asked of a video model: the stored model id, what to make, and the shape of the clip. */
export type VideoRequest = {
  model: string;
  prompt: string;
  /** The clip's length in seconds; null for the model's own. */
  seconds: number | null;
  /** The clip's aspect ratio, such as `16:9`; null for the model's own. */
  aspectRatio: string | null;
  /** The clip's resolution, such as `720p`; null for the model's own. */
  resolution: string | null;
  /** Whether the clip has sound; null for the model's own. */
  audio: boolean | null;
  /** The images the clip opens and closes on, each a `data:` URL of its bytes. */
  firstFrame: string | null;
  lastFrame: string | null;
  /** The images the model works from, each a `data:` URL of its bytes. */
  references: string[];
};

/** A job a provider started: the id it knows the job by, and the address that answers where it stands. */
export type StartedVideo = { jobId: string; pollingUrl: string };

/** A started job the provider is asked about: its stored model id and its polling address. */
export type VideoJobRef = { model: string; pollingUrl: string };

/**
 * Where a job stands: `working` while the provider makes the video, `completed` with the address
 * of the video and what it cost, or `failed` with why it ended without one.
 */
export type VideoStanding =
  | { status: "working" }
  | { status: "completed"; contentUrl: string; usage: MediaUsageMetadata }
  | { status: "failed"; reason: string };

/** The statuses of a job that ended without a video. */
const FAILED_STATUSES = new Set(["failed", "cancelled", "expired"]);

/** What starting a job answers: the job's id and its polling address. */
const Started = Type.Object({ id: Type.String({ minLength: 1 }), polling_url: Type.String({ minLength: 1 }) });

/** What a job's polling address answers: its status, and once it ended its video's addresses, cost, and error. */
const Polled = Type.Object({
  status: Type.String({ minLength: 1 }),
  unsigned_urls: Type.Optional(Type.Array(Type.String())),
  usage: Type.Optional(Type.Object({ cost: Type.Optional(Type.Number({ minimum: 0 })) })),
  error: Type.Optional(Type.Union([Type.String(), Type.Object({ message: Type.String() })])),
});

function headers(endpoint: ModelEndpoint) {
  return { Authorization: `Bearer ${endpoint.apiKey.trim()}`, "User-Agent": MODEL_USER_AGENT };
}

/**
 * An address the provider named, checked to be on the origin of its Videos API, so the key is
 * sent nowhere else.
 */
function providerUrl(provider: ProviderDef, endpoint: ModelEndpoint, named: string): string {
  const api = new URL(mediaUrl(provider, "video", endpoint.baseURL, ""));
  const url = URL.canParse(named, api) ? new URL(named, api) : null;
  if (url === null || url.origin !== api.origin) {
    throw new MediaError(`${provider.label} named an address outside its API for the video`);
  }
  return url.toString();
}

/** Calls the provider; a call that does not reach it throws `MediaError`, the key left out of its message. */
async function call<T>(provider: ProviderDef, endpoint: ModelEndpoint, send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new MediaError(redactApiKey(`${provider.label} could not be reached for the video: ${reason}`, endpoint.apiKey));
  }
}

function imagePart(url: string) {
  return { type: "image_url", image_url: { url } };
}

/** The body that starts a job: the model's own id, the prompt, and each setting the request names. */
function startBody(model: string, request: VideoRequest) {
  const frames = [
    ...(request.firstFrame === null ? [] : [{ ...imagePart(request.firstFrame), frame_type: "first_frame" }]),
    ...(request.lastFrame === null ? [] : [{ ...imagePart(request.lastFrame), frame_type: "last_frame" }]),
  ];
  return {
    model,
    prompt: request.prompt,
    ...(request.seconds === null ? {} : { duration: request.seconds }),
    ...(request.aspectRatio === null ? {} : { aspect_ratio: request.aspectRatio }),
    ...(request.resolution === null ? {} : { resolution: request.resolution }),
    ...(request.audio === null ? {} : { generate_audio: request.audio }),
    ...(frames.length ? { frame_images: frames } : {}),
    ...(request.references.length ? { input_references: request.references.map(imagePart) } : {}),
  };
}

/**
 * Starts the job that makes one video on the provider the model id names, called with the key at
 * `endpoint`. `signal` stops the call. A request the provider refuses, cannot be reached for, or
 * answers without a job throws `MediaError`, the key left out of its message.
 */
export async function startVideo(
  request: VideoRequest,
  endpoint: ModelEndpoint,
  signal: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<StartedVideo> {
  const { provider, model } = providerForModel(request.model);
  const url = mediaUrl(provider, "video", endpoint.baseURL, "");
  const response = await call(provider, endpoint, () =>
    fetchFn(url, {
      method: "POST",
      headers: { ...headers(endpoint), "Content-Type": "application/json" },
      body: JSON.stringify(startBody(model, request)),
      signal,
    }),
  );
  const body = await jsonBody(response);
  if (!response.ok) {
    throw new MediaError(redactApiKey(refusalOf(provider, "video", response, body), endpoint.apiKey));
  }
  const started = body !== null && isObjectNode(body) ? keepMatching(Started, body) : null;
  if (started === null) {
    throw new MediaError(`${provider.label} started no video`);
  }
  return { jobId: started.id, pollingUrl: providerUrl(provider, endpoint, started.polling_url) };
}

/** Why a job ended without a video: its error's message, else its status. */
function failureOf(polled: Static<typeof Polled>): string {
  const message = Value.Check(Type.String(), polled.error) ? polled.error : polled.error?.message;
  return message?.trim() || polled.status;
}

/** Where a job stands, from what its polling address answered: a completed job that names no video has failed. */
function standingOf(job: VideoJobRef, endpoint: ModelEndpoint, polled: Static<typeof Polled>): VideoStanding {
  const { provider } = providerForModel(job.model);
  if (FAILED_STATUSES.has(polled.status)) {
    return { status: "failed", reason: failureOf(polled) };
  }
  if (polled.status !== "completed") {
    return { status: "working" };
  }
  const named = polled.unsigned_urls?.[0];
  if (named === undefined) {
    return { status: "failed", reason: `${provider.label} completed the job without a video` };
  }
  const cost = polled.usage?.cost;
  return {
    status: "completed",
    contentUrl: providerUrl(provider, endpoint, named),
    usage: {
      model: job.model,
      input_tokens: 0,
      output_tokens: 0,
      cost_usd: cost ?? 0,
      cost_source: cost === undefined ? "unavailable" : "provider",
    },
  };
}

/**
 * Where the job stands at the provider, asked with the key at `endpoint`. An answer the provider refuses, cannot be reached for, or that is
 * no job throws `MediaError`.
 */
export async function pollVideo(
  job: VideoJobRef,
  endpoint: ModelEndpoint,
  signal: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<VideoStanding> {
  const { provider } = providerForModel(job.model);
  const url = providerUrl(provider, endpoint, job.pollingUrl);
  const response = await call(provider, endpoint, () => fetchFn(url, { headers: headers(endpoint), signal }));
  const body = await jsonBody(response);
  if (!response.ok) {
    throw new MediaError(redactApiKey(refusalOf(provider, "video", response, body), endpoint.apiKey));
  }
  const polled = body !== null && isObjectNode(body) ? keepMatching(Polled, body) : null;
  if (polled === null) {
    throw new MediaError(`${provider.label} did not say where the video stands`);
  }
  return standingOf(job, endpoint, polled);
}

/** A video a job made: its bytes and its media type. */
export type DownloadedVideo = { bytes: Buffer; mime: string };

/** The video a completed job made, read from `contentUrl` with the key and refused past `maxBytes`. */
export type VideoDownload = { model: string; contentUrl: string; maxBytes: number };

/**
 * Downloads the video of a completed job. A download the provider refuses, cannot be reached
 * for, or that is larger than `maxBytes` throws `MediaError`.
 */
export async function downloadVideo(
  download: VideoDownload,
  endpoint: ModelEndpoint,
  signal: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<DownloadedVideo> {
  const { provider } = providerForModel(download.model);
  const url = providerUrl(provider, endpoint, download.contentUrl);
  const response = await call(provider, endpoint, () => fetchFn(url, { headers: headers(endpoint), signal }));
  if (!response.ok) {
    throw new MediaError(`${provider.label} refused the video (${response.status})`);
  }
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > download.maxBytes) {
    throw new MediaError(`the video is ${declared} bytes, above the ${download.maxBytes} a home takes`);
  }
  const bytes = Buffer.from(await call(provider, endpoint, () => response.arrayBuffer()));
  if (bytes.length > download.maxBytes) {
    throw new MediaError(`the video is ${bytes.length} bytes, above the ${download.maxBytes} a home takes`);
  }
  return { bytes, mime: response.headers.get("content-type")?.split(";")[0]?.trim() || "video/mp4" };
}
