// The logins a Builder session reads through. A Builder session has no source guild, so its reach is
// its organisation's own: the verified Notion connector's logins of the organisation or the
// platform. The logins it was granted are the granted requests of its own log, and nothing else.

import { Type } from "typebox";
import { isVerifiedNotion, getMcpServer } from "../connectors/servers.js";
import {
  callConnectionTool,
  connectionSummary,
  type ConnectionRead,
  type ConnectionReadResult,
  type ConnectionSummary,
} from "../conversation/connection-reads.js";
import { ConversationConflictError, ConversationError } from "../conversation/errors.js";
import type { BuilderSessionRow } from "../db/builder.js";
import {
  getConversationMessage,
  listConversationMessages,
  updateConversationMessage,
  type ConversationMessageRow,
} from "../db/conversations.js";
import { getMcpConnection, type McpConnectionRow } from "../db/mcp.js";
import type { Queryable } from "../db/pg.js";
import type { UserRow } from "../db/users.js";
import { matchingJson } from "../lib/decode.js";
import type { ConnectorLogin } from "../mcp/pool.js";
import type { BuilderMcpClient } from "./connected.js";
import { usesLogins, withLockedBuilderSession } from "./session.js";

export const BUILDER_CONNECTION_ACCESS_WIDGET = "builder_connection_access";
export const BUILDER_REQUEST_CONNECTION_ACCESS = "builder_request_connection_access";

// One refusal for a login that is missing, another organisation's, a guild's or an agent's, not
// Notion's, or disconnected, so asking tells the coach nothing about it.
const LOGIN_UNAVAILABLE = "connection is not available to this Builder session";

/** The request the coach makes to read through a login: the turn pauses on it until the operator grants or declines it. */
export type BuilderAccessWidget = {
  widget: typeof BUILDER_CONNECTION_ACCESS_WIDGET;
  await_operator: true;
  granted: false;
  connection: ConnectionSummary;
  reason: string;
  title: string;
};

/** What a request answers when the session already reads through the login. */
export type BuilderAccessHeld = { connection: ConnectionSummary; granted: true };

/** What a tool answers when the session holds no grant on the login it names. */
export type BuilderAccessRequired = { error: "access_required"; connection: ConnectionSummary; hint: string };

/** What answering an access request reads from its widget: the login it asks to read through. */
const AccessRequestSchema = Type.Object({
  widget: Type.Literal(BUILDER_CONNECTION_ACCESS_WIDGET),
  connection: Type.Object({ id: Type.String() }),
});

/** The login an access request in a Builder log asks for, or null when the message is no such request. */
function requestedConnectionId(message: ConversationMessageRow): string | null {
  if (message.payload.role !== "tool" || message.metadata.tool_name !== BUILDER_REQUEST_CONNECTION_ACCESS) {
    return null;
  }
  return matchingJson(AccessRequestSchema, message.payload.content)?.connection.id ?? null;
}

function ownedByOrgOrPlatform(connection: McpConnectionRow, orgId: string): boolean {
  return connection.owner_scope === "platform" || (connection.owner_scope === "org" && connection.owner_id === orgId);
}

/** The login a Builder session of `orgId` may use, or null when it may not or that cannot be told. */
async function eligibleLogin(db: Queryable, orgId: string, connectionId: string): Promise<ConnectorLogin | null> {
  const connection = await getMcpConnection(db, connectionId);
  if (!connection || connection.status !== "connected" || !ownedByOrgOrPlatform(connection, orgId)) {
    return null;
  }
  const server = await getMcpServer(db, connection.mcp_server_id);
  return server && isVerifiedNotion(server) ? { connection, server } : null;
}

/** The login `connectionId` names for a session that may still use logins; a 422 ConversationError otherwise. */
export async function requireEligibleLogin(
  db: Queryable,
  session: BuilderSessionRow,
  connectionId: string,
): Promise<ConnectorLogin> {
  const login = (await usesLogins(db, session)) ? await eligibleLogin(db, session.org_id, connectionId) : null;
  if (login === null) {
    throw new ConversationError(422, LOGIN_UNAVAILABLE);
  }
  return login;
}

/** Whether the operator granted the login in this session's own log. */
export async function holdsReadGrant(db: Queryable, sessionId: string, connectionId: string): Promise<boolean> {
  const messages = await listConversationMessages(db, "builder", sessionId);
  return messages.some(
    (message) => message.metadata.access_status === "granted" && requestedConnectionId(message) === connectionId,
  );
}

/** The login while the session may use it and holds its read grant, or null. */
export async function grantedLogin(
  db: Queryable,
  session: BuilderSessionRow,
  connectionId: string,
): Promise<ConnectorLogin | null> {
  if (!(await usesLogins(db, session)) || !(await holdsReadGrant(db, session.id, connectionId))) {
    return null;
  }
  return eligibleLogin(db, session.org_id, connectionId);
}

/** What a tool answers when it needs a read grant the session does not hold on `login`. */
export function builderAccessRequired(login: ConnectorLogin): BuilderAccessRequired {
  return {
    error: "access_required",
    connection: connectionSummary(login),
    hint: `Call ${BUILDER_REQUEST_CONNECTION_ACCESS} with this connection id and a reason, then wait for the operator.`,
  };
}

/** Asks the operator to let the session read through a login, for `reason`. */
export async function requestBuilderAccess(
  db: Queryable,
  session: BuilderSessionRow,
  connectionId: string,
  reason: string,
): Promise<BuilderAccessWidget | BuilderAccessHeld> {
  const login = await requireEligibleLogin(db, session, connectionId);
  const connection = connectionSummary(login);
  if (await holdsReadGrant(db, session.id, connectionId)) {
    return { connection, granted: true };
  }
  return {
    widget: BUILDER_CONNECTION_ACCESS_WIDGET,
    await_operator: true,
    granted: false,
    connection,
    reason: reason.trim(),
    title: `Grant read access to ${connection.server.display_name}`,
  };
}

/** What a Builder session reads through its logins with. */
export type BuilderReadDeps = { db: Queryable; mcp: BuilderMcpClient | null };

/** Calls one read-only tool on a login the session was granted. */
export async function readThroughLogin(
  deps: BuilderReadDeps,
  session: BuilderSessionRow,
  connectionId: string,
  read: ConnectionRead,
): Promise<ConnectionReadResult | BuilderAccessRequired> {
  if (!deps.mcp) {
    throw new ConversationError(422, "connection tools are unavailable");
  }
  const login = await requireEligibleLogin(deps.db, session, connectionId);
  if (!(await holdsReadGrant(deps.db, session.id, connectionId))) {
    return builderAccessRequired(login);
  }
  return callConnectionTool(deps.db, deps.mcp, login, read);
}

/** An operator's answer to an access request, and who gave it. */
export type BuilderAccessAnswer = { status: "granted" | "declined"; user: UserRow };

/**
 * Keeps the operator's answer on the access request at `seq`, under the session's lock so a request
 * is answered once. A grant needs a session that may still use logins and an eligible login.
 */
export async function answerBuilderAccess(
  db: Queryable,
  session: BuilderSessionRow,
  seq: number,
  answer: BuilderAccessAnswer,
): Promise<void> {
  await withLockedBuilderSession(db, session.id, async (client, locked) => {
    const message = await getConversationMessage(client, "builder", locked.id, seq);
    const connectionId = message && requestedConnectionId(message);
    if (!message || !connectionId) {
      throw new ConversationError(404, "access request not found");
    }
    if (message.metadata.access_status !== undefined) {
      throw new ConversationConflictError(`access request is already ${message.metadata.access_status}`);
    }
    if (answer.status === "granted") {
      await requireEligibleLogin(client, locked, connectionId);
    }
    await updateConversationMessage(client, "builder", {
      session_id: locked.id,
      seq,
      payload: message.payload,
      metadata: {
        ...message.metadata,
        access_status: answer.status,
        access_resolved_at: new Date().toISOString(),
        resolved_by_user_id: answer.user.id,
      },
    });
  });
}
