import { Type } from "typebox";
import { Value } from "typebox/value";
import { keepMatching } from "../lib/decode.js";
import { isObjectNode, type JsonValue } from "../lib/json.js";
import { LISTING_TIMEOUT_MS, MODEL_USER_AGENT } from "./completion.js";
import { catalogModelId, generatesMedia, type MediaKind, type ProviderDef } from "./providers.js";

// What a provider's media APIs share, as OpenRouter serves them: each kind of media has an API
// under the provider's base URL, at `/images` or `/videos`, which lists its models at `/models`.

/** How each kind of media is reached and named: its API's path under the base URL, and its plural. */
const MEDIA = {
  image: { path: "/images", plural: "images" },
  video: { path: "/videos", plural: "videos" },
} as const;

/** A media model a provider lists: its stored id, `{provider}/{model}`, and its name. */
export type MediaModel = { id: string; label: string };

/** The provider made no media: it refused the request, could not be reached, or answered without any. */
export class MediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaError";
  }
}

/** What a refused request's body says: the provider's message. */
const ErrorBody = Type.Object({ message: Type.String({ minLength: 1 }) });

/** A row of a media model listing: the id the provider knows the model by, and its name. */
const ListedModel = Type.Object({ id: Type.String({ minLength: 1 }), name: Type.Optional(Type.String()) });

/** A response body as JSON; null when it is not JSON. */
export async function jsonBody(response: Response): Promise<JsonValue | null> {
  const text = await response.text();
  try {
    const body: JsonValue = JSON.parse(text);
    return body;
  } catch {
    return null;
  }
}

/** The address of a path of the provider's API for a kind of media, at `baseURL` or the provider's own. */
export function mediaUrl(provider: ProviderDef, kind: MediaKind, baseURL: string | null | undefined, path: string): string {
  const base = (baseURL || provider.baseURL || "").replace(/\/+$/, "");
  if (!generatesMedia(provider, kind) || !base) {
    throw new MediaError(`${provider.label} does not generate ${MEDIA[kind].plural}`);
  }
  return `${base}${MEDIA[kind].path}${path}`;
}

/** Why the provider refused a request for a kind of media: the message of its error body, else its status alone. */
export function refusalOf(provider: ProviderDef, kind: MediaKind, response: Response, body: JsonValue | null): string {
  const error = body !== null && isObjectNode(body) && body.error !== undefined && isObjectNode(body.error) ? body.error : {};
  const message = keepMatching(ErrorBody, error)?.message;
  const refusal = `${provider.label} refused the ${kind} (${response.status})`;
  return message ? `${refusal}: ${message}` : refusal;
}

/**
 * The models of a kind of media `provider` lists, by name; a provider that generates none of
 * that kind lists none. A listing that cannot be fetched or read throws `MediaError`.
 */
export async function listMediaModels(provider: ProviderDef, kind: MediaKind, fetchFn: typeof fetch = fetch): Promise<MediaModel[]> {
  if (!generatesMedia(provider, kind)) {
    return [];
  }
  let response: Response;
  try {
    response = await fetchFn(mediaUrl(provider, kind, null, "/models"), {
      headers: { Accept: "application/json", "User-Agent": MODEL_USER_AGENT },
      signal: AbortSignal.timeout(LISTING_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new MediaError(`${provider.label} could not be reached for its ${kind} models: ${reason}`);
  }
  const body = response.ok ? await jsonBody(response) : null;
  const rows = body !== null && isObjectNode(body) && Array.isArray(body.data) ? body.data : null;
  if (rows === null) {
    throw new MediaError(`${provider.label} did not list its ${kind} models (${response.status})`);
  }
  return rows
    .flatMap((row) => (Value.Check(ListedModel, row) ? [row] : []))
    .map((row) => ({ id: catalogModelId(provider.id, row.id), label: row.name?.trim() || row.id }))
    .sort((left, right) => left.label.localeCompare(right.label));
}
