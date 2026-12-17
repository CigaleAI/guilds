import { AgentFiles, type WorkspaceDir } from "../lib/agent-file.js";
import { unlink } from "node:fs/promises";
import { SecretNameTaken } from "../db/errors.js";
import { type AgentFile, AgentFileError, homeOfDirectory, readAgentFile } from "../lib/agent-file.js";
import { CredentialError, secretPayload, validateSecretDescription, validateSecretName } from "../credentials/validate.js";
import { encryptPayload } from "../credentials/crypto.js";
import { newId } from "../lib/ids.js";
import {
  countSecretsCreatedByAgent,
  getSecretByName,
  insertSecret,
  updateSecret,
  type SecretRow,
} from "../db/secrets.js";
import { bindQuery, type Queryable } from "../db/pg.js";

/** Secrets one agent may have created in its organisation. */
export const AGENT_SECRET_CAP = 20;
/** Largest value file `secret_store` reads. */
export const SECRET_FILE_MAX_BYTES = 16 * 1024;

export class AgentSecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentSecretError";
  }
}

/** The db/ functions the secrets an agent creates are written through, on `db`. */
function agentSecretsDatabase(db: Queryable) {
  return {
    getSecretByName: bindQuery(db, getSecretByName),
    countSecretsCreatedByAgent: bindQuery(db, countSecretsCreatedByAgent),
    insertSecret: bindQuery(db, insertSecret),
    updateSecret: bindQuery(db, updateSecret),
  };
}

export type AgentSecretsDatabase = ReturnType<typeof agentSecretsDatabase>;

/** The agent a secret is stored for: its id and its organisation's. */
export type SecretAgent = { id: string; orgId: string };

/** A secret an agent stores: its name and description as the agent gave them, and its value. */
export type AgentSecretInput = { name: unknown; description: unknown; value: string };

/** What `secret_store` changed, for the caller to refresh environments with. */
export type StoredSecret = {
  secretId: string;
  name: string;
  rotated: boolean;
  value: string;
};

/**
 * Reads a value file from the agent's workspace: a regular file under its home (see
 * `readAgentFile`), at most 16 KiB of UTF-8 with no NUL byte. The whitespace around the value is
 * stripped; a value of only whitespace is refused.
 */
export async function readSecretFile(workspaceDir: WorkspaceDir, file: string): Promise<{ value: string; path: string }> {
  let read: AgentFile;
  try {
    read = await readAgentFile(workspaceDir, file, SECRET_FILE_MAX_BYTES);
  } catch (error) {
    if (!(error instanceof AgentFileError)) {
      throw error;
    }
    const message = {
      outside: `file must be a path under ${homeOfDirectory(workspaceDir)}, not a link out of it`,
      missing: `file not found: ${file}`,
      not_file: "file must be a regular file",
      too_large: `file is larger than ${SECRET_FILE_MAX_BYTES / 1024} KiB`,
    }[error.problem];
    throw new AgentSecretError(message);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
  } catch {
    throw new AgentSecretError("file must be UTF-8 text");
  }
  if (text.includes("\0")) {
    throw new AgentSecretError("file must not contain a NUL byte");
  }
  const value = text.trim();
  if (!value) {
    throw new AgentSecretError("file is empty");
  }
  return { value, path: read.path };
}

/**
 * Saves a value as a secret granted to the agent that produced it, on `db`. A taken name is
 * rotated when this agent created that secret and is its only grant; otherwise refused.
 */
export async function storeAgentSecret(
  db: Queryable,
  agent: SecretAgent,
  input: AgentSecretInput,
  now: Date = new Date(),
): Promise<StoredSecret> {
  return storeAgentSecretThrough(agentSecretsDatabase(db), agent, input, now);
}

/**
 * Saves a value as a secret granted to the agent that produced it, through `db`, the
 * dependencies object a unit test fakes.
 */
export async function storeAgentSecretThrough(
  db: AgentSecretsDatabase,
  agent: SecretAgent,
  input: AgentSecretInput,
  now: Date = new Date(),
): Promise<StoredSecret> {
  let name: string;
  let description: string;
  let payload: { value: string };
  try {
    name = validateSecretName(input.name);
    description = validateSecretDescription(input.description);
    payload = secretPayload(input.value);
  } catch (error) {
    if (error instanceof CredentialError) {
      throw new AgentSecretError(error.message);
    }
    throw error;
  }
  const [ciphertext, nonce] = encryptPayload(payload);
  const existing = await db.getSecretByName(agent.orgId, name);
  if (existing !== null) {
    if (!ownsAlone(existing, agent.id)) {
      throw new AgentSecretError(`${name} is taken in this organisation; choose another name`);
    }
    const row = await db.updateSecret(String(existing.id), { description, ciphertext, nonce }, now);
    if (row === null) {
      throw new AgentSecretError(`${name} is taken in this organisation; choose another name`);
    }
    return { secretId: String(row.id), name, rotated: true, value: payload.value };
  }
  if ((await db.countSecretsCreatedByAgent(agent.id)) >= AGENT_SECRET_CAP) {
    throw new AgentSecretError(
      `this agent already stored ${AGENT_SECRET_CAP} secrets; an operator must delete one first`,
    );
  }
  try {
    const row = await db.insertSecret(
      {
        secretId: newId("sec"),
        orgId: agent.orgId,
        name,
        description,
        access: { org_wide: false, guild_ids: [], agent_ids: [agent.id] },
        ciphertext,
        nonce,
        createdByAgentId: agent.id,
      },
      now,
    );
    return { secretId: String(row.id), name, rotated: false, value: payload.value };
  } catch (error) {
    if (error instanceof SecretNameTaken) {
      throw new AgentSecretError(`${name} is taken in this organisation; choose another name`);
    }
    throw error;
  }
}

/** This agent created the secret and is its only grant. */
function ownsAlone(row: SecretRow, agentId: string): boolean {
  if (row.org_wide || row.created_by_agent_id !== agentId) {
    return false;
  }
  return row.grants.length === 1 && row.grants[0]!.agent_id === agentId;
}

/** Removes the value file once its secret is saved. */
export async function removeSecretFile(home: WorkspaceDir, resolved: string): Promise<void> {
  if (home instanceof AgentFiles) return home.operations.remove(resolved, SECRET_FILE_MAX_BYTES);
  await unlink(resolved).catch(() => undefined);
}
