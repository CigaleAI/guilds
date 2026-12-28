// The logins a Builder session reads through. A Builder session has no source guild, so its reach is
// its organisation's own: the verified Notion connector's logins of the organisation or the
// platform. The logins it reads through are the ones granted in the current request of its own log.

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
import { getConversationMessage } from "../db/conversations.js";
import { getMcpConnection, type McpConnectionRow } from "../db/mcp.js";
import type { Queryable } from "../db/pg.js";
import type { UserRow } from "../db/users.js";
import type { ConnectorLogin } from "../mcp/pool.js";
import { readRequestLog, type RequestLog } from "../notion-access/binding.js";
import {
  accessCard,
  ACCESS_REQUEST_TOOLS,
  answerNotionCard,
  boundCard,
  NOTION_ACCESS_EXPIRED,
  readGrantSeq,
  type BoundCard,
} from "../notion-access/cards.js";
import type { BuilderMcpClient } from "./connected.js";
import { rereadOwnedBuilderSession, usesLogins, withLockedBuilderSession } from "./session.js";
import type { BuilderSessionCall } from "./tools.js";

export const BUILDER_CONNECTION_ACCESS_WIDGET = "builder_connection_access";
export const BUILDER_REQUEST_CONNECTION_ACCESS = ACCESS_REQUEST_TOOLS.builder;

// One refusal for a login that is missing, another organisation's, a guild's or an agent's, not
// Notion's, or disconnected, so asking tells the coach nothing about it.
const LOGIN_UNAVAILABLE = "connection is not available to this Builder session";

/** The request the coach makes to read through a login: the turn pauses on it until the operator grants or declines it. */
export type BuilderAccessWidget = BoundCard & {
  widget: typeof BUILDER_CONNECTION_ACCESS_WIDGET;
  await_operator: true;
  granted: false;
  connection: ConnectionSummary;
  reason: string;
  title: string;
};

/** What a request answers when the operator already granted the login in it. */
export type BuilderAccessHeld = { connection: ConnectionSummary; granted: true };

/** What a tool answers when the current request holds no grant on the login it names. */
export type BuilderAccessRequired = { error: "access_required"; connection: ConnectionSummary; hint: string };

function ownedByOrgOrPlatform(connection: McpConnectionRow, orgId: string): boolean {
  return connection.owner_scope === "platform" || (connection.owner_scope === "org" && connection.owner_id === orgId);
}

/** The login a Builder session of `orgId` may use, or null when it may not or that cannot be told. */
export async function eligibleLogin(db: Queryable, orgId: string, connectionId: string): Promise<ConnectorLogin | null> {
  const connection = await getMcpConnection(db, connectionId);
  if (!connection || connection.status !== "connected" || !ownedByOrgOrPlatform(connection, orgId)) {
    return null;
  }
  const server = await getMcpServer(db, connection.mcp_server_id);
  return server && isVerifiedNotion(server) ? { connection, server } : null;
}

/** The login `connectionId` names for a session that may use logins for `user`; a 422 ConversationError otherwise. */
export async function requireEligibleLogin(
  db: Queryable,
  session: BuilderSessionRow,
  user: Pick<UserRow, "id">,
  connectionId: string,
): Promise<ConnectorLogin> {
  const login = (await usesLogins(db, session.id, user)) ? await eligibleLogin(db, session.org_id, connectionId) : null;
  if (login === null) {
    throw new ConversationError(422, LOGIN_UNAVAILABLE);
  }
  return login;
}

/** The session's log with `user`'s current request, which is none when the session may not use logins for `user`. */
export async function builderRequestLog(db: Queryable, session: BuilderSessionRow, user: Pick<UserRow, "id">): Promise<RequestLog> {
  const log = await readRequestLog(db, { surface: "builder", id: session.id, org_id: session.org_id }, user);
  return (await usesLogins(db, session.id, user)) ? log : { ...log, request: null };
}

/** What a tool answers when it needs a read grant the current request does not hold on `login`. */
export function builderAccessRequired(login: ConnectorLogin): BuilderAccessRequired {
  return {
    error: "access_required",
    connection: connectionSummary(login),
    hint: `Call ${BUILDER_REQUEST_CONNECTION_ACCESS} with this connection id and a reason, then wait for the operator.`,
  };
}

/** Asks the operator to let the current request read through a login, for `reason`. */
export async function requestBuilderAccess(
  db: Queryable,
  call: BuilderSessionCall,
  connectionId: string,
  reason: string,
): Promise<BuilderAccessWidget | BuilderAccessHeld> {
  const login = await requireEligibleLogin(db, call.session, call.user, connectionId);
  const connection = connectionSummary(login);
  const log = await builderRequestLog(db, call.session, call.user);
  if (readGrantSeq(log, login.connection) !== null) {
    return { connection, granted: true };
  }
  if (log.request === null) {
    throw new ConversationError(422, LOGIN_UNAVAILABLE);
  }
  return {
    widget: BUILDER_CONNECTION_ACCESS_WIDGET,
    ...boundCard(log.request, login.connection, call.messageSeq),
    await_operator: true,
    granted: false,
    connection,
    reason: reason.trim(),
    title: `Grant read access to ${connection.server.display_name}`,
  };
}

/** What a Builder session reads through its logins with. */
export type BuilderReadDeps = { db: Queryable; mcp: BuilderMcpClient | null };

/** Calls one read-only tool on a login the current request was granted. */
export async function readThroughLogin(
  deps: BuilderReadDeps,
  call: BuilderSessionCall,
  connectionId: string,
  read: ConnectionRead,
): Promise<ConnectionReadResult | BuilderAccessRequired> {
  if (!deps.mcp) {
    throw new ConversationError(422, "connection tools are unavailable");
  }
  const login = await requireEligibleLogin(deps.db, call.session, call.user, connectionId);
  if (readGrantSeq(await builderRequestLog(deps.db, call.session, call.user), login.connection) === null) {
    return builderAccessRequired(login);
  }
  return callConnectionTool(deps.db, deps.mcp, login, read);
}

/** An operator's answer to an access request, and who gave it. */
export type BuilderAccessAnswer = { status: "granted" | "declined"; user: UserRow };

/**
 * Keeps the operator's answer on the access request at `seq`, under the session's lock so a request
 * is answered once. A card whose request, session or login has moved on is refused.
 */
export async function answerBuilderAccess(
  db: Queryable,
  session: BuilderSessionRow,
  seq: number,
  { status, user }: BuilderAccessAnswer,
): Promise<void> {
  await withLockedBuilderSession(db, session.id, async (client, locked) => {
    const current = await rereadOwnedBuilderSession(client, locked, user);
    const message = await getConversationMessage(client, "builder", locked.id, seq);
    const card = message && accessCard("builder", message);
    if (current === null || !card) {
      throw new ConversationError(404, "access request not found");
    }
    const answered = message.metadata.notion_access?.status ?? message.metadata.access_status;
    if (answered !== undefined) {
      throw new ConversationConflictError(`access request is already ${answered}`);
    }
    const login = await eligibleLogin(client, locked.org_id, card.connection.id);
    const log = await builderRequestLog(client, current, user);
    if (!(await answerNotionCard(client, log, { seq, login: login?.connection ?? null }, status))) {
      throw new ConversationConflictError(NOTION_ACCESS_EXPIRED);
    }
  });
}
