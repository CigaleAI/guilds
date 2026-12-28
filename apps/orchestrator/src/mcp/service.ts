import { mcpSchema } from "./tools.js";
import { authorisedLogin, mcpDatabase, type McpDatabase } from "./database.js";
import { mcpErrorClass } from "./errors.js";
import type { UsedCredentials } from "./login-auth.js";
import type { McpPool, McpToolCall } from "./pool.js";
import { isReadOnlyRemote, type LoadedConnector } from "../connectors/servers.js";
import type { McpConnectionRow, McpToolRow } from "../db/mcp.js";
import type { Queryable } from "../db/pg.js";
import type { ToolInputSchema } from "../db/schema/index.js";
import type { FunctionTool } from "../lib/tool-schema.js";
import { storedTokenRedactions } from "../oauth/index.js";
import { writeLog } from "../observability/log.js";
import type { Redactions } from "../secrets/index.js";

/**
 * A tool a connection offers: its names, what it does and takes, whether Studio may proxy it
 * (`isReadOnlyRemote`), and its schema for the model (`mcpSchema`).
 */
export type ConnectionTool = {
  namespaced_name: string;
  remote_name: string;
  description: string;
  input_schema: ToolInputSchema;
  read_only: boolean;
  schema: FunctionTool;
};

/** A tool as a connection lists it: a stored row, or one its server's listing just returned. */
export type ListedConnectionTool = Pick<
  McpToolRow,
  "namespaced_name" | "remote_name" | "description" | "input_schema" | "read_only_hint"
>;

/**
 * Why a login stopped working. `unauthorised`: its server refuses the credentials it holds, or
 * it no longer holds any. `installation_gone`: GitHub no longer knows the installation it was
 * granted through. `never_connected`: the sign-in or key that would have made it a login failed,
 * and no login was there before.
 */
export type LoginFailure = "unauthorised" | "installation_gone" | "never_connected";

/** What retiring a login does to its row: a login that worked stays, disconnected, for its owner to reconnect. */
const RETIRED_AS: Record<LoginFailure, "disconnected" | "deleted"> = {
  unauthorised: "disconnected",
  installation_gone: "disconnected",
  never_connected: "deleted",
};

/** A listed tool as `server`'s connection offers it, with its read-only flag and its schema for the model. */
export function resolveConnectionTool(server: LoadedConnector, tool: ListedConnectionTool): ConnectionTool {
  return {
    namespaced_name: tool.namespaced_name,
    remote_name: tool.remote_name,
    description: tool.description,
    input_schema: tool.input_schema,
    read_only: isReadOnlyRemote(server, tool.remote_name, tool.read_only_hint),
    schema: mcpSchema(tool),
  };
}

/** The tools a connection to `server` last listed, as stored. */
export async function connectionTools(
  db: Queryable,
  connection: McpConnectionRow,
  server: LoadedConnector,
): Promise<ConnectionTool[]> {
  const rows = await mcpDatabase(db).listMcpTools(connection.id);
  return rows.map((row) => resolveConnectionTool(server, row));
}

/**
 * The tools a connection to `server` lists now: synced through the pool, which lists them from
 * the server again once its last listing is older than the pool's tool TTL. A listing that fails
 * answers the tools as stored.
 */
export async function currentTools(
  pool: Pick<McpPool, "syncTools" | "database">,
  connection: McpConnectionRow,
  server: LoadedConnector,
): Promise<ConnectionTool[]> {
  try {
    return (await pool.syncTools(connection, server)).map((tool) => resolveConnectionTool(server, tool));
  } catch {
    const rows = await pool.database.listMcpTools(connection.id);
    return rows.map((row) => resolveConnectionTool(server, row));
  }
}

/**
 * Calls a tool on a connection through the pool, and answers its result as text. A connection
 * that is gone throws `McpDisconnectedError`; a connector that is gone throws `McpError`, as does a
 * login that has left the generation the call names. Every secret the call runs with is added to `used`.
 */
export async function callTool(
  pool: Pick<McpPool, "call" | "database">,
  call: McpToolCall,
  used?: UsedCredentials,
): Promise<string> {
  const { connection, server } = await authorisedLogin(pool.database, call);
  return pool.call(connection, server, { tool: call.tool, arguments: call.arguments, caller: call.caller }, used);
}

/**
 * What the answer or the failure of a call on a login is redacted with: every secret the call ran
 * with (`used`), the tokens of `connection`, the login as read before the call, and those it stores
 * now, which another call may have renewed. A login that is gone or cannot be read again adds none,
 * so the call's own outcome stands.
 */
export async function redactionsAfterCall(
  database: Pick<McpDatabase, "getMcpConnection">,
  connection: McpConnectionRow,
  used: UsedCredentials,
): Promise<Redactions> {
  const before = Object.entries(storedTokenRedactions(connection));
  const [reread] = await Promise.allSettled([database.getMcpConnection(connection.id)]);
  if (reread.status === "rejected") {
    writeLog("error", "a login could not be read again after its call", {
      source: "backend",
      operation: "mcp.redact",
      error_type: mcpErrorClass(reread.reason),
      connection_id: connection.id,
    });
  }
  const stored = reread.status === "fulfilled" ? reread.value : null;
  return {
    ...(stored === null ? {} : storedTokenRedactions(stored)),
    ...Object.fromEntries(before.map(([name, value]) => [`${name}_before_call`, value])),
    ...Object.fromEntries([...used].map((value, index) => [`mcp_${connection.id}_used_${index + 1}`, value])),
  };
}

/**
 * Retires a login that stopped working: disconnected, or deleted when it never connected, as
 * `failure` says, and forgotten by the pool when the box has one. A login that has left the
 * generation of `connection` is left as it is.
 */
export async function retireLogin(
  pool: Pick<McpPool, "forget"> | null,
  db: Queryable,
  connection: McpConnectionRow,
  failure: LoginFailure,
): Promise<void> {
  const database = mcpDatabase(db);
  const retired =
    RETIRED_AS[failure] === "deleted"
      ? await database.deleteNeverConnectedMcpConnection(connection)
      : await database.markMcpConnectionDisconnected(connection, new Date());
  if (retired !== null) {
    pool?.forget(connection.id);
  }
}

/** What a login that stopped working is retired through, built once from the app's services. */
export type LoginRetirement = {
  /** Retires a login that stopped working, and the pool forgets it (`retireLogin`). */
  retireLogin: (connection: McpConnectionRow, failure: LoginFailure) => Promise<void>;
};

/** The retirement of logins on `db`, each forgotten by `pool` when the box has one (`retireLogin`). */
export function loginRetirement(pool: Pick<McpPool, "forget"> | null, db: Queryable): LoginRetirement {
  return {
    retireLogin: (connection, failure) => retireLogin(pool, db, connection, failure),
  };
}
