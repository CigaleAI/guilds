import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ImageUsageMetadata } from "../db/schema/index.js";
import { keepMatching } from "../lib/decode.js";
import { isObjectNode, type JsonValue } from "../lib/json.js";
import {
  LISTING_TIMEOUT_MS,
  MODEL_USER_AGENT,
  ProviderUsage,
  providerForModel,
  redactApiKey,
  type ModelEndpoint,
} from "./completion.js";
import { catalogModelId, type ProviderDef } from "./providers.js";

// A provider's Images API, as OpenRouter serves it: `POST {base}/images` makes one image from a
// prompt and the images it is given, and `GET {base}/images/models` lists the models that do.

/** An image asked of an image model: the stored model id, what to make, and the images to work from. */
export type ImageRequest = {
  model: string;
  prompt: string;
  /** The images the model edits or works from, each a `data:` URL of its bytes. */
  references: string[];
};

/** An image a model made: its bytes, its media type, and what the call spent. */
export type GeneratedImage = { bytes: Buffer; mime: string; usage: ImageUsageMetadata };

/** An image model a provider lists: its stored id, `{provider}/{model}`, and its name. */
export type ImageModel = { id: string; label: string };

/** The provider made no image: it refused the request, could not be reached, or answered without one. */
export class ImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageError";
  }
}

/** One image of an Images API response: its bytes in base64, and its media type. */
const ImageData = Type.Object({ b64_json: Type.String({ minLength: 1 }), media_type: Type.String({ minLength: 1 }) });

/** What a refused request's body says: the provider's message. */
const ErrorBody = Type.Object({ message: Type.String({ minLength: 1 }) });

/** A row of an image model listing: the id the provider knows the model by, and its name. */
const ListedImageModel = Type.Object({ id: Type.String({ minLength: 1 }), name: Type.Optional(Type.String()) });

/** A response body as JSON; null when it is not JSON. */
async function jsonBody(response: Response): Promise<JsonValue | null> {
  const text = await response.text();
  try {
    const body: JsonValue = JSON.parse(text);
    return body;
  } catch {
    return null;
  }
}

/** The address of a path of the provider's Images API, at `baseURL` or the provider's own. */
function imagesUrl(provider: ProviderDef, baseURL: string | null | undefined, path: string): string {
  const base = (baseURL || provider.baseURL || "").replace(/\/+$/, "");
  if (!provider.images || !base) {
    throw new ImageError(`${provider.label} does not generate images`);
  }
  return `${base}/images${path}`;
}

/** Why the provider refused a request: the message of its error body, else its status alone. */
function refusalOf(provider: ProviderDef, status: number, body: JsonValue | null): string {
  const error = body !== null && isObjectNode(body) && body.error !== undefined && isObjectNode(body.error) ? body.error : {};
  const message = keepMatching(ErrorBody, error)?.message;
  return message ? `${provider.label} refused the image (${status}): ${message}` : `${provider.label} refused the image (${status})`;
}

/** What the call spent, as its response reports it: a count or a cost it leaves out is zero. */
function imageUsageOf(model: string, body: JsonValue): ImageUsageMetadata {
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
    throw new ImageError(`${provider.label} returned no image`);
  }
  return { bytes: Buffer.from(data.b64_json, "base64"), mime: data.media_type, usage: imageUsageOf(model, body) };
}

/**
 * One image from the provider the model id names, called with the key at `endpoint`. `signal`
 * stops the call. A request the provider refuses, cannot be reached for, or answers without an
 * image throws `ImageError`, the key left out of its message.
 */
export async function generateImage(
  request: ImageRequest,
  endpoint: ModelEndpoint,
  signal: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<GeneratedImage> {
  const { provider, model } = providerForModel(request.model);
  const url = imagesUrl(provider, endpoint.baseURL, "");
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
    throw new ImageError(redactApiKey(`${provider.label} could not be reached for the image: ${reason}`, endpoint.apiKey));
  }
  const body = await jsonBody(response);
  if (!response.ok) {
    throw new ImageError(redactApiKey(refusalOf(provider, response.status, body), endpoint.apiKey));
  }
  return generatedImageOf(provider, request.model, body);
}

/**
 * The image models `provider` lists, by name; a provider that generates no images lists none. A
 * listing that cannot be fetched or read throws `ImageError`.
 */
export async function listImageModels(provider: ProviderDef, fetchFn: typeof fetch = fetch): Promise<ImageModel[]> {
  if (!provider.images) {
    return [];
  }
  let response: Response;
  try {
    response = await fetchFn(imagesUrl(provider, null, "/models"), {
      headers: { Accept: "application/json", "User-Agent": MODEL_USER_AGENT },
      signal: AbortSignal.timeout(LISTING_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ImageError(`${provider.label} could not be reached for its image models: ${reason}`);
  }
  const body = response.ok ? await jsonBody(response) : null;
  const rows = body !== null && isObjectNode(body) && Array.isArray(body.data) ? body.data : null;
  if (rows === null) {
    throw new ImageError(`${provider.label} did not list its image models (${response.status})`);
  }
  return rows
    .flatMap((row) => (Value.Check(ListedImageModel, row) ? [row] : []))
    .map((row) => ({ id: catalogModelId(provider.id, row.id), label: row.name?.trim() || row.id }))
    .sort((left, right) => left.label.localeCompare(right.label));
}
