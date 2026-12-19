import { Type, type Static } from "typebox";
import { decryptPayload } from "../credentials/crypto.js";
import type { OrgModelProviderRow } from "../db/orgs.js";
import { keepMatching } from "../lib/decode.js";
import { writeLog } from "../observability/log.js";
import { PolicyError } from "../policy/index.js";
import type { CompletionMetadata, CostSource, TokenUsage } from "../db/schema/index.js";
import { parseModelId, providerLabel, providerById, type ProviderDef } from "./providers.js";
import { getOrgModelProvider } from "../db/orgs.js";
import { bindQuery, type Queryable } from "../db/pg.js";

// The credentials a run calls a provider with. Core asks one function for them: an extension
// point (docs/architecture/extension-points.md) whose core default reads the organisation's own
// row. Core knows nothing beyond this: who pays and what the usage callback does are the
// implementation's.

export type ModelUsage = {
  run_id: string;
  model: string;
  usage: TokenUsage;
  cost_usd: number;
  cost_source: CostSource;
};

export type ModelCredentials = {
  apiKey: string;
  baseURL?: string;
  /** Called once per completion; a failure is logged and never fails the run. */
  onUsage?(usage: ModelUsage): Promise<void>;
};

/** Listing and validation are free. Video polling resumes the original job. */
export type MediaRequest =
  | { kind: "image" | "video"; phase: "check" }
  | { kind: "image"; phase: "start"; model: string }
  | { kind: "video"; phase: "start" | "poll"; model: string; jobId: string };

export type ModelCredentialsProvider = {
  /** An explicit empty key disables System One. Undefined leaves the instance setting in effect. */
  systemOneKey?(orgId: string): Promise<string | undefined>;
  /** The credentials of a provider for an organisation, or null while it is not connected. May throw a `PolicyError`. */
  modelCredentials(orgId: string, provider: string, media?: MediaRequest): Promise<ModelCredentials | null>;
};

/** The last characters of a key, shown in place of it. */
export function keyHint(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length <= 4) {
    return trimmed;
  }
  return trimmed.slice(-4);
}

export function missingKeyMessage(provider: string): string {
  return `connect a ${providerLabel(provider)} key on Model keys`;
}

/** Raised when a model is saved or run for a provider the organisation has not connected. */
export class ModelNotConnectedError extends Error {
  status = 422;
  provider: string;

  constructor(provider: string, message = missingKeyMessage(provider)) {
    super(message);
    this.name = "ModelNotConnectedError";
    this.provider = provider;
  }
}

/** The db/ function an organisation's provider rows are read through, on `db`. */
function modelProviderStore(db: Queryable) {
  return {
    getOrgModelProvider: bindQuery(db, getOrgModelProvider),
  };
}

export type ModelProviderStore = ReturnType<typeof modelProviderStore>;

/** What a connected provider's row stores encrypted: its key, and the base URL of a local endpoint. */
export const ProviderSecret = Type.Object({
  api_key: Type.String(),
  base_url: Type.Optional(Type.String()),
});
export type ProviderSecret = Static<typeof ProviderSecret>;

/** What a provider row's payload holds of its secret: each field of it it has, as the field is typed. */
const StoredProviderSecret = Type.Partial(ProviderSecret);

/** The key and base URL a provider is connected with; the base URL is the local endpoint's, null for any other provider. */
export type ProviderAccess = { apiKey: string; baseURL: string | null };

/** The stored secret of a provider row: its key, and the base URL of a local endpoint. */
export function decryptProviderRow(
  row: Pick<OrgModelProviderRow, "ciphertext" | "nonce">,
  masterKey?: Buffer,
): ProviderAccess {
  if (!row.ciphertext || !row.nonce) {
    return { apiKey: "", baseURL: null };
  }
  const secret = keepMatching(StoredProviderSecret, decryptPayload(row.ciphertext, row.nonce, masterKey)) ?? {};
  return { apiKey: secret.api_key?.trim() ?? "", baseURL: secret.base_url?.trim() || null };
}

/** Core's default: the organisation's row for the provider on `db`, and no usage callback. */
export function coreModelCredentials(db: Queryable, masterKey?: Buffer): ModelCredentialsProvider {
  return coreModelCredentialsThrough(modelProviderStore(db), masterKey);
}

/**
 * Core's default: the organisation's row for the provider, read through `store`, the
 * dependencies object a unit test fakes, and no usage callback.
 */
export function coreModelCredentialsThrough(store: ModelProviderStore, masterKey?: Buffer): ModelCredentialsProvider {
  return {
    async modelCredentials(orgId, provider) {
      const row = await store.getOrgModelProvider(orgId, provider);
      if (!row) {
        return null;
      }
      const secret = decryptProviderRow(row, masterKey);
      const definition = providerById(provider);
      if (definition?.id !== "local" && !secret.apiKey) {
        return null;
      }
      return { apiKey: secret.apiKey, ...(secret.baseURL ? { baseURL: secret.baseURL } : {}) };
    },
  };
}

/** A provider that connects nothing: what a loop runs with when nothing resolves credentials. */
export const NO_CREDENTIALS: ModelCredentialsProvider = {
  async modelCredentials() {
    return null;
  },
};

/** The provider of a stored model id; throws for an id without a provider prefix. */
export function requireProvider(model: string): ProviderDef {
  const parsed = parseModelId(model);
  if (!parsed) {
    throw new ModelNotConnectedError("", "model must be {provider}/{model}");
  }
  return parsed.provider;
}

/** Resolves the credentials a model runs with; throws when the provider is not connected. */
export async function resolveModelCredentials(
  credentials: ModelCredentialsProvider,
  orgId: string,
  model: string,
  media?: MediaRequest,
): Promise<ModelCredentials> {
  const provider = requireProvider(model);
  const resolved = await credentials.modelCredentials(orgId, provider.id, media);
  if (!resolved) {
    throw new ModelNotConnectedError(provider.id);
  }
  return resolved;
}

/** The check a save runs: the model's provider is connected for the organisation. */
export async function assertModelConnected(
  credentials: ModelCredentialsProvider,
  orgId: string,
  model: string,
  media?: MediaRequest,
): Promise<void> {
  await resolveModelCredentials(credentials, orgId, model, media);
}

export function isPolicyError(error: unknown): error is PolicyError {
  return error instanceof PolicyError;
}

/** What a completion's metadata says about its usage, for the credentials' callback. */
export function modelUsageOf(runId: string, model: string, metadata: CompletionMetadata): ModelUsage {
  const { input_tokens, output_tokens, cache_read_tokens } = metadata.usage;
  return {
    run_id: runId,
    model,
    usage: { input_tokens, output_tokens, cache_read_tokens },
    cost_usd: metadata.cost_usd,
    cost_source: metadata.cost_source,
  };
}

/** A usage callback that threw: what it threw. The run it reported on carries on. */
export type UsageCallbackFailure = { error: unknown };

/** Hands a completion's usage to the credentials' callback, when they have one; the failure when it threw. */
export async function deliverModelUsage(
  credentials: ModelCredentials,
  usage: ModelUsage,
): Promise<UsageCallbackFailure | null> {
  if (!credentials.onUsage) {
    return null;
  }
  try {
    await credentials.onUsage(usage);
    return null;
  } catch (error) {
    return { error };
  }
}

/** Reports a completion's usage to the credentials' callback; a failure is logged and never fails the run. */
export async function reportModelUsage(credentials: ModelCredentials, usage: ModelUsage): Promise<void> {
  const failure = await deliverModelUsage(credentials, usage);
  if (failure === null) {
    return;
  }
  writeLog(
    "warn",
    "model usage callback failed",
    { source: "backend", operation: "models.usage_callback", run_id: usage.run_id },
    failure.error,
  );
}
