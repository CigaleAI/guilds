import { Type } from "typebox";
import { Value } from "typebox/value";
import type { MediaUsageMetadata } from "../db/schema/index.js";
import { keepMatching } from "../lib/decode.js";
import { isObjectNode, type JsonValue } from "../lib/json.js";
import {
  MODEL_USER_AGENT,
  ProviderUsage,
  providerForModel,
  redactApiKey,
  type ModelEndpoint,
} from "./completion.js";
import { jsonBody, MediaError, mediaUrl, refusalOf } from "./media.js";
import type { ProviderDef } from "./providers.js";

// A provider's Images API, as OpenRouter serves it: `POST {base}/images` makes one image from a
// prompt and the images it is given.

/** An image asked of an image model: the stored model id, what to make, and the images to work from. */
export type ImageRequest = {
  model: string;
  prompt: string;
  /** The images the model edits or works from, each a `data:` URL of its bytes. */
  references: string[];
};

/** An image a model made: its bytes, its media type, and what the call spent. */
export type GeneratedImage = { bytes: Buffer; mime: string; usage: MediaUsageMetadata };

/** One image of an Images API response: its bytes in base64, and its media type. */
const ImageData = Type.Object({ b64_json: Type.String({ minLength: 1 }), media_type: Type.String({ minLength: 1 }) });

/** What the call spent, as its response reports it: a count or a cost it leaves out is zero. */
function imageUsageOf(model: string, body: JsonValue): MediaUsageMetadata {
  const reported = isObjectNode(body) && body.usage !== undefined && isObjectNode(body.usage) ? body.usage : {};
  const usage = keepMatching(ProviderUsage, reported) ?? {};
  return {
    model,
    input_tokens: usage.prompt_tokens ?? 0,
    output_tokens: usage.completion_tokens ?? 0,
    cost_usd: usage.cost ?? 0,
    cost_source: usage.cost === undefined ? "unavailable" : "provider",
  };
}

/** The image a response carries, with what the call on `model` spent; refused when it carries none. */
function generatedImageOf(provider: ProviderDef, model: string, body: JsonValue | null): GeneratedImage {
  const data = body !== null && isObjectNode(body) && Array.isArray(body.data) ? body.data[0] : undefined;
  if (body === null || !Value.Check(ImageData, data)) {
    throw new MediaError(`${provider.label} returned no image`);
  }
  return { bytes: Buffer.from(data.b64_json, "base64"), mime: data.media_type, usage: imageUsageOf(model, body) };
}

/**
 * One image from the provider the model id names, called with the key at `endpoint`. `signal`
 * stops the call. A request the provider refuses, cannot be reached for, or answers without an
 * image throws `MediaError`, the key left out of its message.
 */
export async function generateImage(
  request: ImageRequest,
  endpoint: ModelEndpoint,
  signal: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<GeneratedImage> {
  const { provider, model } = providerForModel(request.model);
  const url = mediaUrl(provider, "image", endpoint.baseURL, "");
  const references = request.references.map((reference) => ({ type: "image_url", image_url: { url: reference } }));
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${endpoint.apiKey.trim()}`,
        "Content-Type": "application/json",
        "User-Agent": MODEL_USER_AGENT,
      },
      body: JSON.stringify({
        model,
        prompt: request.prompt,
        response_format: "b64_json",
        ...(references.length ? { input_references: references } : {}),
      }),
      signal,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new MediaError(redactApiKey(`${provider.label} could not be reached for the image: ${reason}`, endpoint.apiKey));
  }
  const body = await jsonBody(response);
  if (!response.ok) {
    throw new MediaError(redactApiKey(refusalOf(provider, "image", response, body), endpoint.apiKey));
  }
  return generatedImageOf(provider, request.model, body);
}
