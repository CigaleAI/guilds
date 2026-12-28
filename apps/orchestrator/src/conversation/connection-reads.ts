// What the coaches share when they read through a login: how they name it, and the proxy that calls
// its read-only tools. Which logins a session may read through is each coach's own decision.

import { Type, type Static } from "typebox";
import { isPlatformNotion } from "../connectors/servers.js";
import type { Queryable } from "../db/pg.js";
import { capBytes } from "../lib/bytes.js";
import type { JsonObject } from "../lib/json.js";
import type { UsedCredentials } from "../mcp/login-auth.js";
import { OPERATOR_CALLER, type ConnectorLogin, type McpPool } from "../mcp/pool.js";
import { callTool, connectionTools, redactionsAfterCall } from "../mcp/service.js";
import { errorMessage } from "../observability/log.js";
import { redact } from "../secrets/index.js";
import { ConversationError } from "./errors.js";
import { wrapEvidence } from "./trust.js";

const CONNECTION_RESULT_MAX_BYTES = 64 * 1024;

/** A login as a coach's tool result names it: its server, whose it is, the account, and whether it is connected. */
export const ConnectionSummary = Type.Object({
  id: Type.String(),
  server: Type.Object({ id: Type.String(), slug: Type.String(), display_name: Type.String() }),
  owner_scope: Type.Union([Type.Literal("platform"), Type.Literal("org"), Type.Literal("guild"), Type.Literal("agent")]),
  account_hint: Type.Union([Type.String(), Type.Null()]),
  status: Type.String(),
});
export type ConnectionSummary = Static<typeof ConnectionSummary>;

/** A call a coach makes of a login's tool, by the tool's namespaced or remote name. */
export type ConnectionRead = { tool: string; arguments: JsonObject };

/** What a read-only tool on a granted login answered: the login, the tool, and its redacted text as evidence. */
export type ConnectionReadResult = {
  connection: ConnectionSummary;
  tool: string;
  content: string;
  truncated?: true;
};

export function connectionSummary(login: ConnectorLogin): ConnectionSummary {
  return {
    id: login.connection.id,
    server: {
      id: login.server.id,
      slug: login.server.slug,
      display_name: login.server.display_name || login.server.slug,
    },
    owner_scope: login.connection.owner_scope,
    account_hint: login.connection.account_hint,
    status: login.connection.status,
  };
}

/**
 * Proxies one read-only tool on a login the operator granted; on Notion's, only on the sign-in
 * `login` was granted on. The result is redacted against the
 * credentials the call ran with and those the login stores, byte-capped, and wrapped as untrusted
 * evidence. What a failed call said, whatever failed, is redacted the same way.
 */
export async function callConnectionTool(
  db: Queryable,
  mcp: Pick<McpPool, "call" | "database">,
  login: ConnectorLogin,
  read: ConnectionRead,
): Promise<ConnectionReadResult> {
  const { connection, server } = login;
  if (connection.status !== "connected") {
    throw new ConversationError(422, `connection is ${connection.status}`);
  }
  const wanted = read.tool.trim();
  const listed = (await connectionTools(db, connection, server)).find(
    (tool) => tool.namespaced_name === wanted || tool.remote_name === wanted,
  );
  if (!listed) {
    throw new ConversationError(422, `tool ${wanted} is not listed on this connection`);
  }
  if (!listed.read_only) {
    throw new ConversationError(422, `tool ${listed.namespaced_name} is not read-only; only read-only tools are proxied`);
  }
  const used: UsedCredentials = new Set();
  let raw: string;
  try {
    raw = await callTool(
      mcp,
      {
        connectionId: connection.id,
        ...(isPlatformNotion(server) ? { loginGeneration: connection.login_generation } : {}),
        tool: listed.remote_name,
        arguments: read.arguments,
        caller: OPERATOR_CALLER,
      },
      used,
    );
  } catch (error) {
    const said = redact(errorMessage(error), await redactionsAfterCall(mcp.database, connection, used));
    throw new ConversationError(422, `${server.slug} call failed: ${said}`);
  }
  const redactions = await redactionsAfterCall(mcp.database, connection, used);
  const [content, truncated] = capBytes(redact(raw, redactions), CONNECTION_RESULT_MAX_BYTES);
  return {
    connection: connectionSummary(login),
    tool: listed.namespaced_name,
    content: wrapEvidence({
      source: "connection_tool",
      coordinates: { connection_id: connection.id, tool: listed.namespaced_name },
      body: content,
    }),
    ...(truncated ? { truncated: true } : {}),
  };
}
