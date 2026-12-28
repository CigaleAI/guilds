import type { WorkspaceDir } from "../lib/agent-file.js";
import { instanceCredentials } from "../connectors/instance.js";
import {
  connectorCode,
  effectiveTool,
  serverManifest,
  stateHooks,
  type ConnectorCode,
  type LoadedConnector,
  type ListedServerTool,
  type StateHook,
} from "../connectors/servers.js";
import {
  ConnectorError,
  isConnectorError,
  type ConnectorContext,
  type ConnectorTool,
  type Credentials,
  type LookupOption,
  type RemoteInfo,
  type RemoteSession,
} from "../connectors/types.js";
import type { McpConnectionRow, McpToolRow, McpToolsOff } from "../db/mcp.js";
import type { ConnectionSettings } from "../db/schema/index.js";
import type { Queryable } from "../db/pg.js";
import { utcMonth } from "../db/usage.js";
import { TOKEN_REFRESH_MS } from "../github/tokens.js";
import type { JsonObject, JsonValue } from "../lib/json.js";
import { parseWrittenJson } from "../lib/parse-json.js";
import { omitEmptyOptionalStrings } from "../lib/tool-schema.js";
import { proxyFetch, type FetchFn } from "../net/http.js";
import { writeLog } from "../observability/log.js";
import type { OrgPolicy } from "../policy/index.js";
import { redact, redactJson, withJsonEscapes, type RedactionForms, type Redactions } from "../secrets/index.js";
import {
  McpCallNotSentError,
  McpDisconnectedError,
  McpError,
  mcpErrorClass,
  logCallFailure,
  parseCallFailure,
  redactedCallError,
  type McpErrorClass,
} from "./errors.js";
import { listedFromRows, remoteConnectorTool, type ListedTool } from "./tools.js";
import { CALL_TOOL_TIMEOUT_MS, McpSession, publicOnly, type ToolAnswer } from "./session.js";
import { authorisedLogin, mcpDatabase, type CalledLogin, type McpDatabase } from "./database.js";
import {
  connectionCredentials,
  credentialToken,
  headersFor,
  isLoginReadable,
  isOauth,
  loginSecrets,
  namedRedactions,
  readyLogin,
  recordLoginSecrets,
  refreshLogin,
  resolveSessionAuth,
  unreadableLoginRefusal,
  withAuthRetry,
  type Login,
  type UsedCredentials,
} from "./login-auth.js";

export const TOOLS_TTL_MS = 10 * 60 * 1000;
/** Run start waits at most this long for every connector's State hook before running without them. */
export const STATE_TIMEOUT_MS = 5_000;
/** A State hook's value is replaced with `unavailable` above this many serialised bytes. */
export const STATE_MAX_BYTES = 32_000;

function latestListedAt(rows: McpToolRow[]): number | null {
  let latest = 0;
  for (const row of rows) {
    const ms = Date.parse(row.listed_at);
    if (Number.isFinite(ms) && ms > latest) {
      latest = ms;
    }
  }
  return latest > 0 ? latest : null;
}

/** The tools of a login's listing that start Off, at the login's owner; null when there are none, or no owner to hold them. */
function toolsStartingOff(connection: McpConnectionRow, offered: ListedServerTool[]): McpToolsOff | null {
  const scope = connection.owner_scope;
  const scopeId = scope === "platform" ? null : connection.owner_id;
  if (scope !== "platform" && scopeId === null) {
    return null;
  }
  const namespacedNames = offered.filter((tool) => !tool.default_enabled).map((tool) => tool.namespaced_name);
  return namespacedNames.length > 0 ? { owner: { scope, scopeId }, namespacedNames } : null;
}

function serverUrl(server: LoadedConnector): string {
  const url = server.config.url?.trim();
  if (!url) {
    throw new McpError("mcp server is missing a url");
  }
  return url;
}

/** A login and the connector it signs into. */
export type ConnectorLogin = { connection: McpConnectionRow; server: LoadedConnector };

/**
 * Who makes a tool call: the organisation a call on a platform login counts against, and the
 * agent workspace an adapter reads and writes files in. An operator's call has neither.
 */
export type McpCaller = { orgId: string | null; workspaceDir: WorkspaceDir | null };

/** The caller of a call no agent makes: it counts against no organisation and has no workspace. */
export const OPERATOR_CALLER: McpCaller = { orgId: null, workspaceDir: null };

/** A call of one of a login's remote tools: its name on the remote, its arguments, and who calls it. */
export type RemoteCall = { tool: string; arguments: JsonObject; caller: McpCaller };

/** A call of a connection's tool: the login it is authorised on, the tool's remote name, its arguments, and who calls it. */
export type McpToolCall = RemoteCall & CalledLogin;

/**
 * How a login's tools are listed: `force` lists them again however fresh the stored listing is,
 * and `validate` runs the connector's check first, by default when forced.
 */
export type ToolListing = { force?: boolean; validate?: boolean };

/** A search for a settings property's values: the property marked `x-lookup`, and the text searched for. */
export type SettingsLookup = { property: string; q: string };

/** A pooled session, the credential it sends, empty when it sends none, when that expires, and the login generation it was opened in. */
type PooledSession = { session: McpSession; token: string; expiresAt: number | null; loginGeneration: string };

/** Whether `pooled` still speaks for `connection`: opened in the generation the login is in, on a credential that is not about to expire. */
function sessionServes(pooled: PooledSession, connection: McpConnectionRow): boolean {
  const fresh = pooled.expiresAt === null || pooled.expiresAt - Date.now() > TOKEN_REFRESH_MS;
  return fresh && pooled.loginGeneration === connection.login_generation;
}

/** The login a call or a State hook runs on, with every secret it has run with. */
type TrackedLogin = Login & { used: UsedCredentials };

/** Why a State hook gave no value: the only words State and the logs carry about it. */
type StateUnavailableReason =
  | "state hook failed"
  | `timed out after ${typeof STATE_TIMEOUT_MS} ms`
  | "credentials could not be read"
  | "value is not JSON"
  | `value exceeds ${typeof STATE_MAX_BYTES} bytes`;

/**
 * What reading a State hook came to: its value, null when it has none, or why there is none, with
 * the class of what was thrown, null when nothing was.
 */
type StateOutcome =
  | { kind: "value"; value: JsonValue | null }
  | { kind: "unavailable"; reason: StateUnavailableReason; errorClass: McpErrorClass | null };

/** The organisation a call on `connection` counts against: the caller's on a platform login; null for a call that is not counted. */
function meteredOrg(connection: McpConnectionRow, caller: McpCaller): string | null {
  return connection.owner_scope === "platform" && caller.orgId ? caller.orgId : null;
}

const NO_REMOTE: RemoteSession = {
  initialize: () => Promise.reject(new ConnectorError("connector has no endpoint")),
  list: () => Promise.reject(new ConnectorError("connector has no endpoint")),
  call: () => Promise.reject(new ConnectorError("connector has no endpoint")),
};

/** The outcome of `work`, or the timed-out one once a State hook's budget passes. */
async function withinStateBudget(work: Promise<StateOutcome>): Promise<StateOutcome> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<StateOutcome>((resolve) => {
        timer = setTimeout(
          () => resolve({ kind: "unavailable", reason: `timed out after ${STATE_TIMEOUT_MS} ms`, errorClass: null }),
          STATE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Studio's stand-in for `McpPool.state`: each key the connectors of an agent's logins fill, without calling them. */
export function previewConnectorState(logins: ConnectorLogin[]): JsonObject {
  const state: JsonObject = {};
  for (const hook of stateHooks()) {
    if (logins.some((login) => login.server.id === hook.serverId)) {
      state[hook.key] = { unavailable: "fetched live at run start" };
    }
  }
  return state;
}

export class McpPool {
  private sessions = new Map<string, PooledSession>();
  private syncedAt = new Map<string, number>();
  private toolsTtlMs: number;
  proxyUrl: string;
  fetchFn: FetchFn;
  /** How an endpoint's session reaches it: through the proxy, refusing private addresses. */
  endpointFetch: FetchFn;
  /** The organisation policy that caps calls on platform logins; none caps nothing. */
  policy: OrgPolicy | null = null;
  /** The db/ functions the pool reads and writes logins, tool listings and call counts through. */
  readonly database: McpDatabase;

  /**
   * The login's pooled session, reopened once the login is reconnected or the credential it sends is
   * within `TOKEN_REFRESH_MS` of expiry. That credential, which may be older than the one `connection` holds, is added to `used`.
   */
  session: (connection: McpConnectionRow, server: LoadedConnector, used?: UsedCredentials) => Promise<McpSession>;

  constructor(database: McpDatabase, toolsTtlMs = TOOLS_TTL_MS, proxyUrl = "") {
    this.database = database;
    this.toolsTtlMs = toolsTtlMs;
    this.proxyUrl = proxyUrl;
    this.fetchFn = proxyFetch(this.proxyUrl);
    this.endpointFetch = publicOnly(proxyFetch(this.proxyUrl, CALL_TOOL_TIMEOUT_MS));
    this.session = async (connection, server, used) => {
      const connectionId = connection.id;
      const current = this.sessions.get(connectionId);
      if (current && sessionServes(current, connection)) {
        used?.add(current.token);
        return current.session;
      }
      const auth = await resolveSessionAuth(this, connection, server);
      const opened = new McpSession(serverUrl(server), auth.headers, this.endpointFetch);
      this.sessions.set(connectionId, {
        session: opened,
        token: auth.token,
        expiresAt: auth.expiresAt,
        loginGeneration: connection.login_generation,
      });
      used?.add(auth.token);
      return opened;
    };
  }

  drop(connectionId: string): void {
    this.sessions.delete(connectionId);
  }

  forget(connectionId: string): void {
    this.drop(connectionId);
    this.syncedAt.delete(connectionId);
  }

  /** Forgets when every login last listed its tools, so each lists again on its next use. */
  forgetListings(): void {
    this.syncedAt.clear();
  }

  private catalogFresh(
    connectionId: string,
    now: Date,
    stored: McpToolRow[] = [],
  ): boolean {
    const synced = this.syncedAt.get(connectionId);
    if (synced !== undefined && now.getTime() - synced < this.toolsTtlMs) {
      return true;
    }
    const listedAt = latestListedAt(stored);
    if (listedAt !== null && now.getTime() - listedAt < this.toolsTtlMs) {
      this.syncedAt.set(connectionId, listedAt);
      return true;
    }
    return false;
  }

  /** The endpoint's session for a saved login: pooled, inside the auth retry, dropped on error. */
  private remoteFor(login: Login, server: LoadedConnector): RemoteSession {
    const run = async <T>(action: (session: McpSession) => Promise<T>): Promise<T> => {
      try {
        return await withAuthRetry(this, login, server, action);
      } catch (error) {
        this.drop(login.connection.id);
        throw error;
      }
    };
    let listed: Promise<ConnectorTool[]> | null = null;
    return {
      initialize: () => run((session) => session.initialize()),
      list: () => {
        listed ??= run((session) => session.listTools()).then((tools) => tools.map(remoteConnectorTool));
        return listed;
      },
      call: (name, args) => run((session) => session.callTool(name, args)),
    };
  }

  /** An unpooled session for credentials that are not saved yet. */
  private remoteForCredentials(server: LoadedConnector, resolved: ConnectorCode, credentials: Credentials): RemoteSession {
    const session = new McpSession(
      serverUrl(server),
      headersFor(credentialToken(credentials, serverManifest(server)), serverManifest(server)),
      this.endpointFetch,
    );
    return {
      initialize: () => session.initialize(),
      list: async () => (await session.listTools()).map(remoteConnectorTool),
      call: (name, args) => session.callTool(name, args),
    };
  }

  private context(
    remote: RemoteSession,
    resolved: ConnectorCode,
    connectionId: string,
    settings: ConnectionSettings,
  ): ConnectorContext {
    return {
      http: this.fetchFn,
      remote: resolved.endpoint ? remote : NO_REMOTE,
      connection_id: connectionId,
      settings,
    };
  }

  /**
   * Runs adapter code on a saved login. An OAuth login gets a fresh token first, and a 401 from
   * the adapter gets one refresh and one retry. A `ConnectorError` leaves as an `McpError`.
   */
  private async onLogin<T>(
    login: Login,
    server: LoadedConnector,
    resolved: ConnectorCode,
    work: (credentials: Credentials, ctx: ConnectorContext) => Promise<T>,
  ): Promise<T> {
    const attempt = () => {
      recordLoginSecrets(login, server);
      const ctx = this.context(this.remoteFor(login, server), resolved, login.connection.id, login.connection.settings);
      const manifest = serverManifest(server);
      const instance = login.connection.owner_scope === "platform" && manifest.auth.instance;
      return work(instance ? instanceCredentials(manifest) : connectionCredentials(login.connection), ctx);
    };
    try {
      recordLoginSecrets(login, server);
      if (isOauth(server)) {
        login.connection = await readyLogin(this, login.connection, server);
      }
      try {
        return await attempt();
      } catch (error) {
        if (!isConnectorError(error) || error.status !== 401 || !isOauth(server)) {
          throw error;
        }
        login.connection = await refreshLogin(this, login.connection, server);
        return await attempt();
      }
    } catch (error) {
      throw isConnectorError(error) ? new McpError(error.message, error.status) : error;
    }
  }

  /** Runs adapter code on credentials that are not saved yet. */
  private async onCredentials<T>(
    server: LoadedConnector,
    credentials: Credentials,
    settings: ConnectionSettings,
    work: (resolved: ConnectorCode, ctx: ConnectorContext) => Promise<T>,
  ): Promise<T> {
    const resolved = connectorCode(server);
    const remote = resolved.endpoint ? this.remoteForCredentials(server, resolved, credentials) : NO_REMOTE;
    try {
      return await work(resolved, this.context(remote, resolved, "", settings));
    } catch (error) {
      throw isConnectorError(error) ? new McpError(error.message, error.status) : error;
    }
  }

  private async validateWith(resolved: ConnectorCode, credentials: Credentials, ctx: ConnectorContext): Promise<string> {
    if (resolved.adapter.validate) {
      return resolved.adapter.validate(credentials, ctx);
    }
    if (resolved.endpoint) {
      await ctx.remote.initialize();
    }
    return "";
  }

  private async listWith(resolved: ConnectorCode, credentials: Credentials, ctx: ConnectorContext): Promise<ConnectorTool[]> {
    if (resolved.adapter.list) {
      return resolved.adapter.list(credentials, ctx);
    }
    if (resolved.endpoint) {
      return ctx.remote.list();
    }
    return [...(resolved.manifest?.tools ?? [])];
  }

  /** Checks credentials and settings before they are saved. Returns the account hint. */
  async validate(
    server: LoadedConnector,
    credentials: Credentials,
    settings: ConnectionSettings = {},
  ): Promise<string> {
    return this.onCredentials(server, credentials, settings, (resolved, ctx) =>
      this.validateWith(resolved, credentials, ctx),
    );
  }

  /** Values for a settings property marked `x-lookup`. */
  async lookup(
    server: LoadedConnector,
    search: SettingsLookup,
    credentials: Credentials,
    settings: ConnectionSettings = {},
  ): Promise<LookupOption[]> {
    return this.onCredentials(server, credentials, settings, (resolved, ctx) => {
      if (!resolved.adapter.lookup) {
        throw new ConnectorError(`${server.slug} has no lookup`, 404);
      }
      return resolved.adapter.lookup(search.property, search.q, credentials, ctx);
    });
  }

  /** Checks a saved login with the settings it is about to store. Returns the account hint. */
  async validateLogin(
    connection: McpConnectionRow,
    server: LoadedConnector,
    settings: ConnectionSettings,
  ): Promise<string> {
    const resolved = connectorCode(server);
    return this.onLogin({ connection }, server, resolved, (credentials, ctx) =>
      this.validateWith(resolved, credentials, { ...ctx, settings }),
    );
  }

  /** What a saved login's endpoint says about itself: its name and instructions. */
  async describeEndpoint(connection: McpConnectionRow, server: LoadedConnector): Promise<RemoteInfo> {
    const resolved = connectorCode(server);
    return this.onLogin({ connection }, server, resolved, (_credentials, ctx) => ctx.remote.initialize());
  }

  /** Values for a settings property marked `x-lookup`, searched with a saved login. */
  async lookupLogin(
    connection: McpConnectionRow,
    server: LoadedConnector,
    property: string,
    query: string,
  ): Promise<LookupOption[]> {
    const resolved = connectorCode(server);
    return this.onLogin({ connection }, server, resolved, (credentials, ctx) => {
      if (!resolved.adapter.lookup) {
        throw new ConnectorError(`${server.slug} has no lookup`, 404);
      }
      return resolved.adapter.lookup(property, query, credentials, ctx);
    });
  }

  async syncTools(
    connection: McpConnectionRow,
    server: LoadedConnector,
    options: ToolListing = {},
  ): Promise<ListedTool[]> {
    const force = options.force ?? false;
    const validate = options.validate ?? force;
    const now = new Date();
    const stored = await this.database.listMcpTools(connection.id);
    if (connection.status !== "connected" || (!force && this.catalogFresh(connection.id, now, stored))) {
      return listedFromRows(stored);
    }
    const resolved = connectorCode(server);
    const login: Login = { connection };
    const tools = await this.onLogin(login, server, resolved, async (credentials, ctx) => {
      if (validate && resolved.adapter.validate) {
        await resolved.adapter.validate(credentials, ctx);
      }
      return this.listWith(resolved, credentials, ctx);
    });
    const offered = tools.flatMap((tool) => {
      const effective = effectiveTool(server, tool);
      return effective === null ? [] : [effective];
    });
    const listed = offered.map((tool) => ({
      remote_name: tool.remote_name,
      namespaced_name: tool.namespaced_name,
      description: tool.description,
      input_schema: tool.input_schema,
      read_only_hint: tool.read_only_hint,
      destructive_hint: tool.destructive_hint,
    }));
    const startOff = toolsStartingOff(login.connection, offered);
    await this.database.storeMcpToolListing(login.connection.id, { tools: listed, startOff }, now);
    this.syncedAt.set(login.connection.id, now.getTime());
    return listed;
  }

  /**
   * Calls one of a login's remote tools and answers its result as text. A call on a platform
   * login counts against the caller's organisation, whose cap may refuse it. The result, and the
   * message of an error, are redacted of every secret the call ran with and of those the login
   * holds once it ends, as they are and as JSON text escapes them. A login whose secrets cannot be
   * read is refused before anything is sent; when they cannot be read afterwards, the outcome is
   * withheld and the call is not repeated. Every secret redacted is added to `used`.
   */
  async call(
    connection: McpConnectionRow,
    server: LoadedConnector,
    call: RemoteCall,
    used: UsedCredentials = new Set(),
  ): Promise<string> {
    const metered = meteredOrg(connection, call.caller);
    const refusal = await this.overCap(metered, server);
    if (refusal !== null) {
      return refusal;
    }
    const refused = unreadableLoginRefusal(connection);
    if (refused !== null) {
      logCallFailure(connection.id, parseCallFailure(refused));
      throw refused;
    }
    const login: TrackedLogin = { connection, used };
    let text: string;
    try {
      const listed = listedFromRows(await this.database.listMcpTools(connection.id));
      const tool = listed.find((item) => item.remote_name === call.tool);
      const argumentsForCall = tool === undefined ? call.arguments : omitEmptyOptionalStrings(call.arguments, tool.input_schema);
      try {
        text = await this.invokeCall(login, server, { ...call, arguments: argumentsForCall });
      } finally {
        await this.recordCall(metered, server);
      }
    } catch (error) {
      logCallFailure(connection.id, parseCallFailure(error));
      throw redactedCallError(error, withJsonEscapes(await this.usedRedactions(login, server)));
    }
    return redact(text, withJsonEscapes(await this.usedRedactions(login, server)));
  }

  /**
   * What the outcome of work on `login` is redacted of: every secret it ran with, and those the
   * stored login holds now, which other work may have renewed. A login that is gone holds none.
   */
  private async usedRedactions(login: TrackedLogin, server: LoadedConnector): Promise<Redactions> {
    recordLoginSecrets(login, server);
    const connectionId = login.connection.id;
    const stored = await this.latestLogin(connectionId);
    if (stored !== null) {
      recordLoginSecrets({ connection: stored, used: login.used }, server);
    }
    return namedRedactions(connectionId, login.used);
  }

  /** The login as stored now, null when it is gone. One that cannot be read is the `McpError` that withholds an outcome. */
  private async latestLogin(connectionId: string): Promise<McpConnectionRow | null> {
    try {
      const stored = await this.database.getMcpConnection(connectionId);
      if (stored !== null && !isLoginReadable(stored)) {
        throw new McpError("the stored credentials could not be decrypted");
      }
      return stored;
    } catch (error) {
      writeLog("error", "a login's credentials could not be read to redact an outcome", {
        source: "backend",
        operation: "mcp.redact",
        error_type: mcpErrorClass(error),
        connection_id: connectionId,
      });
      throw new McpError("the result was withheld because its credentials could not be verified", 502);
    }
  }

  /**
   * Calls a connection's tool with a single `tools/call`, and answers its result with its error
   * status. The login is read again, its generation, its secrets and its cap checked, its credential
   * refreshed and its session started anew before the call; a failure up to there is an
   * `McpCallNotSentError`. Once the call is sent, no answer or failure sends it again, and it counts as
   * `call` counts it. The result and an error are redacted as those of `call` are, except that a login
   * that cannot be read afterwards withholds neither. Every secret redacted is added to `used`.
   */
  async callOnce(call: McpToolCall, used: UsedCredentials = new Set()): Promise<ToolAnswer> {
    try {
      const { session, server, metered } = await this.prepareCallOnce(call, used);
      let answer: ToolAnswer;
      try {
        answer = await session.callToolOnce(call.tool, call.arguments);
      } finally {
        await this.recordSentCall(metered, server);
      }
      return { ...answer, text: redact(answer.text, await this.callOnceRedactions(call.connectionId, used)) };
    } catch (error) {
      this.drop(call.connectionId);
      logCallFailure(call.connectionId, parseCallFailure(error instanceof McpCallNotSentError ? error.cause : error));
      throw redactedCallError(error, await this.callOnceRedactions(call.connectionId, used));
    }
  }

  /**
   * What the outcome of `callOnce` is redacted of: every secret the call ran with, and those the login
   * stores now. A login that is gone or cannot be read adds none, as what the call did must still be told.
   */
  private async callOnceRedactions(connectionId: string, used: UsedCredentials): Promise<RedactionForms> {
    await Promise.allSettled([this.recordStoredSecrets(connectionId, used)]);
    return withJsonEscapes(namedRedactions(connectionId, used));
  }

  /** Adds the secrets the login stores now to `used`; one that is gone, or whose connector is, adds none. */
  private async recordStoredSecrets(connectionId: string, used: UsedCredentials): Promise<void> {
    const stored = await this.latestLogin(connectionId);
    const server = stored && (await this.database.getMcpServer(stored.mcp_server_id));
    if (stored && server) {
      recordLoginSecrets({ connection: stored, used }, server);
    }
  }

  /** What `callOnce` sends `call` on, and the organisation it counts against. Any failure is an `McpCallNotSentError`. */
  private async prepareCallOnce(
    call: McpToolCall,
    used: UsedCredentials,
  ): Promise<{ session: McpSession; server: LoadedConnector; metered: string | null }> {
    try {
      const { connection, server } = await authorisedLogin(this.database, call);
      const metered = meteredOrg(connection, call.caller);
      const refusal = await this.overCap(metered, server);
      if (refusal !== null) {
        throw new McpError(refusal, 429);
      }
      const refused = unreadableLoginRefusal(connection);
      if (refused !== null) {
        throw refused;
      }
      return { session: await this.startSession({ connection, used }, server), server, metered };
    } catch (error) {
      throw new McpCallNotSentError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Counts a call that was sent; one that cannot be counted is logged, as the call's own outcome stands. */
  private async recordSentCall(metered: string | null, server: LoadedConnector): Promise<void> {
    const [recorded] = await Promise.allSettled([this.recordCall(metered, server)]);
    if (recorded.status === "rejected") {
      const cause: unknown = recorded.reason;
      writeLog(
        "error",
        `a sent ${server.slug} call was not counted`,
        { source: "backend", operation: "mcp.record_call", error_type: cause instanceof Error ? cause.name : "Error" },
        cause,
      );
    }
  }

  /**
   * A session just started on a login's endpoint, which replaces its pooled one. A connector whose
   * own code runs its calls is refused, as that code may send a request more than once.
   */
  private async startSession(login: Login, server: LoadedConnector): Promise<McpSession> {
    if (login.connection.status !== "connected") {
      throw new McpDisconnectedError("connection is not connected");
    }
    const { adapter, endpoint } = connectorCode(server);
    if (!endpoint || adapter.call) {
      throw new McpError(`${server.slug} runs its calls in its own code, which may repeat them`, 422);
    }
    recordLoginSecrets(login, server);
    if (isOauth(server)) {
      login.connection = await readyLogin(this, login.connection, server);
    }
    this.drop(login.connection.id);
    return withAuthRetry(this, login, server, async (session) => {
      await session.initialize();
      return session;
    });
  }

  /**
   * The tool result for a call the organisation's cap on this connector's platform login
   * refuses this month, or null while it may call. A call that counts against none is never refused.
   */
  private async overCap(metered: string | null, server: LoadedConnector): Promise<string | null> {
    if (metered === null || this.policy === null) {
      return null;
    }
    const { limits } = await this.policy.standing(metered);
    const slug = server.slug;
    const cap = limits.monthlyConnectorCalls[slug];
    if (cap === undefined) {
      return null;
    }
    const calls = await this.database.countConnectorCalls(metered, server.id, utcMonth());
    return calls >= cap ? `ERROR: ${limits.source} limit reached: ${slug} calls this month` : null;
  }

  /** Counts a call on this connector's platform login against the organisation `metered` names, if any. */
  private async recordCall(metered: string | null, server: LoadedConnector): Promise<void> {
    if (metered !== null) {
      await this.database.recordConnectorCall({ org_id: metered, connector_id: server.id, month: utcMonth() }, new Date());
    }
  }

  private async invokeCall(login: Login, server: LoadedConnector, call: RemoteCall): Promise<string> {
    if (login.connection.status !== "connected") {
      throw new McpDisconnectedError("connection is not connected");
    }
    const resolved = connectorCode(server);
    const workspaceDir = call.caller.workspaceDir;
    return this.onLogin(login, server, resolved, (credentials, ctx) => {
      const called = workspaceDir ? { ...ctx, workspace_dir: workspaceDir } : ctx;
      return resolved.adapter.call
        ? resolved.adapter.call(call.tool, call.arguments, credentials, called)
        : called.remote.call(call.tool, call.arguments);
    });
  }

  /**
   * The State entries connectors add for an agent's logins: every connector with a `state` hook
   * one of the logins signs into. Hooks run in parallel under one budget; a hook that fails,
   * times out, or returns too much yields `{ unavailable }` under its key, never in the words of
   * what it threw.
   */
  async state(logins: ConnectorLogin[]): Promise<JsonObject> {
    const hooks = stateHooks();
    if (!hooks.length) {
      return {};
    }
    const values = await Promise.all(
      hooks.map(async ({ serverId, manifest, key, read }): Promise<[string, JsonValue] | null> => {
        const login = logins.find((item) => item.server.id === serverId);
        if (!login) {
          return null;
        }
        const outcome = await withinStateBudget(this.readState(login, read));
        if (outcome.kind === "value") {
          return outcome.value === null ? null : [key, outcome.value];
        }
        writeLog("warn", `connector state ${manifest.slug}: ${outcome.reason}`, {
          source: "backend",
          operation: "mcp.state",
          error_type: outcome.errorClass,
          connection_id: login.connection.id,
        });
        return [key, { unavailable: outcome.reason }];
      }),
    );
    return Object.fromEntries(values.filter((value): value is [string, JsonValue] => value !== null));
  }

  /**
   * What a State hook reads on a login, its value redacted of the login's secrets, each under its
   * field's name, and of every other one the hook ran with or the login holds once it ends. The value
   * is redacted as JSON data, before the text its size is held against is written. Whatever is thrown
   * is `state hook failed`, as its class and message are the connector's to choose.
   */
  private async readState({ connection, server }: ConnectorLogin, read: StateHook["read"]): Promise<StateOutcome> {
    const login: TrackedLogin = { connection, used: new Set() };
    try {
      if (!isLoginReadable(connection)) {
        return { kind: "unavailable", reason: "credentials could not be read", errorClass: null };
      }
      const value = await this.onLogin(login, server, connectorCode(server), read);
      if (value === null || value === undefined) {
        return { kind: "value", value: null };
      }
      const secrets = { ...loginSecrets(connection, serverManifest(server)), ...(await this.usedRedactions(login, server)) };
      // A hook may answer a value JSON writes otherwise than it holds it, such as a date.
      const written = parseWrittenJson(value);
      if (written === undefined) {
        return { kind: "unavailable", reason: "value is not JSON", errorClass: null };
      }
      const redacted = redactJson(written, withJsonEscapes(secrets));
      if (Buffer.byteLength(JSON.stringify(redacted), "utf8") > STATE_MAX_BYTES) {
        return { kind: "unavailable", reason: `value exceeds ${STATE_MAX_BYTES} bytes`, errorClass: null };
      }
      return { kind: "value", value: redacted };
    } catch (error) {
      return { kind: "unavailable", reason: "state hook failed", errorClass: mcpErrorClass(error) };
    }
  }
}

/**
 * Lists a login's tools again once it connects or its settings change; null when the listing
 * fails, and the login's tools list on its next sync.
 */
export async function relistTools(
  pool: Pick<McpPool, "syncTools">,
  connection: McpConnectionRow,
  server: LoadedConnector,
  listing: ToolListing,
): Promise<ListedTool[] | null> {
  try {
    return await pool.syncTools(connection, server, listing);
  } catch {
    return null;
  }
}

/** The pool of connector sessions whose logins, tool listings and call counts are on `db`. */
export function mcpPool(db: Queryable, toolsTtlMs = TOOLS_TTL_MS, proxyUrl = ""): McpPool {
  return new McpPool(mcpDatabase(db), toolsTtlMs, proxyUrl);
}
