import { instanceCredentials } from "../connectors/instance.js";
import { serverManifest, type LoadedConnector } from "../connectors/servers.js";
import { awaitingSettings } from "../connectors/login.js";
import { authFields } from "../connectors/manifest.js";
import type { Credentials } from "../connectors/types.js";
import { decryptPayload } from "../credentials/crypto.js";
import type { McpConnectionRow } from "../db/mcp.js";
import type { Manifest } from "../db/schema/index.js";
import { GithubInstallationGoneError } from "../github/index.js";
import { mintLoginToken, RepositoryAccessError, type RepositoryToken } from "../github/tokens.js";
import type { JsonObject, JsonValue } from "../lib/json.js";
import type { FetchFn } from "../net/http.js";
import type { Redactions } from "../secrets/index.js";
import { accessExpired, isGithubApp, OAuthReauthError, refreshConnection, TOKEN_FIELDS } from "../oauth/index.js";
import { McpDisconnectedError, McpError, McpLoginReplacedError } from "./errors.js";
import type { McpSession, SessionHeaders } from "./session.js";
import type { McpDatabase } from "./database.js";

/**
 * What a login's session sends: the headers, and the credential one of them carries, empty when none
 * does. `expiresAt` is when that stops working; null when it does not expire while the session lives.
 */
export type SessionAuth = { headers: SessionHeaders; token: string; expiresAt: number | null };

/** The secret values a call has run with, each added as the call takes it, so its answer can be redacted of them. */
export type UsedCredentials = Set<string>;

/**
 * The login an operation runs on. A refresh replaces `connection`, so later steps see the new token.
 * `used`, when the operation keeps one, gains every secret it runs with.
 */
export type Login = { connection: McpConnectionRow; used?: UsedCredentials | undefined };

/**
 * The pool that keeps logins' sessions: the db/ functions it refreshes and disconnects logins
 * through, the fetch it mints GitHub App tokens with, its pooled session for a login, whose
 * credential it adds to the `used` it is given, and how it drops one.
 */
export type SessionPool = {
  readonly database: McpDatabase;
  readonly fetchFn: FetchFn;
  readonly session: (connection: McpConnectionRow, server: LoadedConnector, used?: UsedCredentials) => Promise<McpSession>;
  drop(connectionId: string): void;
};

export function isOauth(server: LoadedConnector): boolean {
  return server.auth === "oauth";
}

function connectionPayload(connection: McpConnectionRow): JsonObject | null {
  try {
    return decryptPayload(connection.ciphertext, connection.nonce);
  } catch {
    return null;
  }
}

/** Whether a login's payload can be decrypted, so the secrets it holds are known. */
export function isLoginReadable(connection: McpConnectionRow): boolean {
  return connectionPayload(connection) !== null;
}

/** Why a call on `connection` is refused before anything is sent: secrets that cannot be read cannot be redacted. Null when they can. */
export function unreadableLoginRefusal(connection: McpConnectionRow): McpError | null {
  return connection.status === "connected" && !isLoginReadable(connection)
    ? new McpError("the call was refused because its credentials could not be read", 502)
    : null;
}

/** Whether a payload field holds a credential: text. A payload's other fields, such as an installation's id, do not. */
function isCredential(value: JsonValue | undefined): value is string {
  return typeof value === "string";
}

/** A login's credentials: every string in its decrypted payload, trimmed. */
export function connectionCredentials(connection: McpConnectionRow): Credentials {
  const credentials: Record<string, string> = {};
  for (const [name, value] of Object.entries(connectionPayload(connection) ?? {})) {
    if (isCredential(value)) {
      credentials[name] = value.trim();
    }
  }
  return credentials;
}

/**
 * The values what a login answers is redacted against: the token fields runs redact, each credential
 * field its manifest does not mark `secret: false`, and the instance key serving a platform login.
 * The rest of its payload, such as the account a login names, is not secret.
 */
export function loginSecrets(connection: McpConnectionRow, manifest: Manifest): Credentials {
  const credentials = connectionCredentials(connection);
  const fields = [...TOKEN_FIELDS, ...authFields(manifest).filter((field) => field.secret !== false).map((field) => field.name)];
  const secrets: Record<string, string> = {};
  for (const name of fields) {
    if (credentials[name]) {
      secrets[name] = credentials[name]!;
    }
  }
  if (connection.owner_scope === "platform" && manifest.auth.instance) {
    Object.assign(secrets, instanceCredentials(manifest));
  }
  return secrets;
}

/** Adds the secrets `login` holds now to those its operation has used, when it keeps them. */
export function recordLoginSecrets(login: Login, server: LoadedConnector): void {
  if (login.used === undefined) {
    return;
  }
  for (const secret of Object.values(loginSecrets(login.connection, serverManifest(server)))) {
    login.used.add(secret);
  }
}

/** The secrets of `used`, each by the name its redaction mark shows. */
export function namedRedactions(connectionId: string, used: UsedCredentials): Redactions {
  return Object.fromEntries([...used].map((secret, index) => [`mcp_${connectionId}_used_${index + 1}`, secret]));
}

/** What an endpoint session sends: an OAuth access token, else the login's `token`, else its first credential field. */
export function credentialToken(credentials: Credentials, manifest: Manifest): string {
  if (credentials.access_token) {
    return credentials.access_token;
  }
  if (credentials.token) {
    return credentials.token;
  }
  const first = authFields(manifest)[0]?.name;
  return (first ? credentials[first] : undefined) ?? "";
}

/** What an endpoint session sends: the manifest's endpoint headers, and the token in its auth header. */
export function headersFor(token: string, manifest: Manifest): SessionHeaders {
  const fixed = { ...manifest.endpoint?.headers };
  if (!token) {
    return fixed;
  }
  const header = manifest.auth.header ?? { name: "Authorization", prefix: "Bearer " };
  return { ...fixed, [header.name]: `${header.prefix}${token}` };
}

/** The credential a login's session sends when it is not a GitHub App's: the instance key on a platform login, else its own. */
function storedSessionToken(connection: McpConnectionRow, manifest: Manifest): string {
  const credentials =
    connection.owner_scope === "platform" && manifest.auth.instance
      ? instanceCredentials(manifest)
      : connectionCredentials(connection);
  return credentialToken(credentials, manifest);
}

export function authHeaders(connection: McpConnectionRow, server: LoadedConnector): SessionHeaders {
  const manifest = serverManifest(server);
  return headersFor(storedSessionToken(connection, manifest), manifest);
}

/**
 * What a login's session sends. A GitHub App login sends an installation token for the
 * repositories it picked, which expires; any other login sends its stored credential.
 */
export async function resolveSessionAuth(
  pool: SessionPool,
  connection: McpConnectionRow,
  server: LoadedConnector,
): Promise<SessionAuth> {
  const manifest = serverManifest(server);
  if (!isGithubApp(server)) {
    return { headers: authHeaders(connection, server), token: storedSessionToken(connection, manifest), expiresAt: null };
  }
  const minted = await mintGithubAppToken(pool, connection);
  return { headers: headersFor(minted.token, manifest), token: minted.token, expiresAt: Date.parse(minted.expiresAt) };
}

/** A GitHub App login's installation token (`mintLoginToken`). GitHub refusing the installation disconnects the login. */
async function mintGithubAppToken(pool: SessionPool, connection: McpConnectionRow): Promise<RepositoryToken> {
  try {
    return await mintLoginToken(pool.database, connection, { fetch: pool.fetchFn });
  } catch (error) {
    if (error instanceof GithubInstallationGoneError) {
      return disconnectLogin(pool, connection);
    }
    throw error instanceof RepositoryAccessError ? new McpError(error.message, 422) : error;
  }
}

/**
 * Disconnects the login and throws the disconnected error. A login that has left the generation of
 * `connection` keeps its row and its session, and `McpLoginReplacedError` is thrown.
 */
async function disconnectLogin(pool: SessionPool, connection: McpConnectionRow): Promise<never> {
  const disconnected = await pool.database.markMcpConnectionDisconnected(connection, new Date());
  if (disconnected === null && (await pool.database.getMcpConnection(connection.id)) !== null) {
    throw new McpLoginReplacedError();
  }
  pool.drop(connection.id);
  throw new McpDisconnectedError("connection is disconnected");
}

/**
 * The login with a fresh access token; a refresh that needs a new authorization disconnects it.
 * A login still waiting for its settings counts as signed in.
 */
export async function readyLogin(pool: SessionPool, connection: McpConnectionRow, server: LoadedConnector): Promise<McpConnectionRow> {
  if (connection.status !== "connected" && !awaitingSettings(connection)) {
    throw new McpDisconnectedError("connection is not connected");
  }
  const payload = connectionPayload(connection);
  if (payload === null || !accessExpired(payload, new Date())) {
    return connection;
  }
  return refreshLogin(pool, connection, server);
}

export async function refreshLogin(pool: SessionPool, connection: McpConnectionRow, server: LoadedConnector): Promise<McpConnectionRow> {
  let refreshed: McpConnectionRow;
  try {
    refreshed = await refreshConnection(pool.database, connection, server, { decrypt: decryptPayload });
  } catch (error) {
    if (error instanceof OAuthReauthError) {
      return disconnectLogin(pool, connection);
    }
    throw error;
  }
  pool.drop(connection.id);
  return refreshed;
}

/**
 * The login after its endpoint refused its credential with a 401. A GitHub App login gets a
 * new installation token with its next session; any other OAuth login refreshes its token.
 */
async function reauthorizeLogin(pool: SessionPool, connection: McpConnectionRow, server: LoadedConnector): Promise<McpConnectionRow> {
  if (isGithubApp(server)) {
    pool.drop(connection.id);
    return connection;
  }
  return refreshLogin(pool, connection, server);
}

/**
 * Runs `action` on the login's session, and once more after a 401 to an OAuth login, which gets a new
 * credential first. An action that must not reach the server twice does not run in it.
 */
export async function withAuthRetry<T>(
  pool: SessionPool,
  login: Login,
  server: LoadedConnector,
  action: (session: McpSession) => Promise<T>,
): Promise<T> {
  recordLoginSecrets(login, server);
  let session = await pool.session(login.connection, server, login.used);
  try {
    return await action(session);
  } catch (error) {
    if (!(error instanceof McpError) || error.status !== 401 || !isOauth(server)) {
      throw error;
    }
    login.connection = await reauthorizeLogin(pool, login.connection, server);
    recordLoginSecrets(login, server);
    session = await pool.session(login.connection, server, login.used);
    return await action(session);
  }
}
