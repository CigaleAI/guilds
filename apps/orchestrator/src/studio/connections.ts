import type pg from "pg";
import { Type } from "typebox";
import { getMcpServer, isPlatformNotion } from "../connectors/servers.js";
import type { ConnectionSummary } from "../conversation/connection-reads.js";
import { matchingJson } from "../lib/decode.js";
import type { ConnectorLogin, McpPool } from "../mcp/pool.js";
import { readRequestLog, type RequestLog } from "../notion-access/binding.js";
import {
  answerNotionCard,
  NOTION_ACCESS_EXPIRED,
  pendingCardSeq,
  readGrantSeq,
  withdrawNotionCards,
} from "../notion-access/cards.js";
import { StudioConflictError, StudioNotFoundError, StudioUnprocessableError } from "./errors.js";
import { projectGuildConnections, type PreviewDeps, type ProjectedConnection } from "./preview.js";
import { withLockedSession } from "./session-lock.js";
import {
  assertLive,
  grantedConnectionIds,
  rereadOwnedSession,
  viewSession,
  type LiveStudioSession,
  type StudioSession,
} from "./session.js";
import { getMcpConnection, type McpConnectionRow } from "../db/mcp.js";
import { getAgent } from "../db/agents.js";
import type { Queryable } from "../db/pg.js";
import {
  getConversationMessage,
  updateConversationMessage,
  type ConversationMessageRow,
} from "../db/conversations.js";
import type { ConversationMessageMetadata, NotionAccessMetadata, ToolMessage } from "../db/schema/index.js";
import { getStudioSession, updateStudioSession, type StudioSessionRow } from "../db/studio.js";
import type { UserRow } from "../db/users.js";

export const STUDIO_CONNECTION_ACCESS_WIDGET = "studio_connection_access";

export type StudioLoginStatus = "pending" | NotionAccessMetadata["status"];

/** A login request the coach made: its tool message, the connection it names, and whether it is bound to the request it was made in. */
export type LoginRecord = {
  seq: number;
  connectionId: string;
  serverId: string;
  bound: boolean;
  payload: ToolMessage;
  metadata: ConversationMessageMetadata;
};

/** What answering a login request reads from its widget: the connection it asks to read through. */
const LoginRequestWidgetSchema = Type.Object({
  widget: Type.Literal(STUDIO_CONNECTION_ACCESS_WIDGET),
  version: Type.Optional(Type.Number()),
  connection: Type.Object({ id: Type.String(), server: Type.Object({ id: Type.String() }) }),
});

/** The login request at a tool message seq; anything else there is not found. */
export function findLoginRecord(message: ConversationMessageRow | null, seq: number): LoginRecord {
  const payload = message?.payload;
  const widget = payload?.role === "tool" ? matchingJson(LoginRequestWidgetSchema, payload.content) : null;
  if (!message || payload?.role !== "tool" || !widget) {
    throw new StudioNotFoundError("login request not found");
  }
  return {
    seq,
    connectionId: widget.connection.id,
    serverId: widget.connection.server.id,
    bound: widget.version !== undefined,
    payload,
    metadata: message.metadata,
  };
}

export function loginStatus(record: LoginRecord): StudioLoginStatus {
  return record.metadata.notion_access?.status ?? record.metadata.access_status ?? "pending";
}

/** The pool Studio calls a granted connection's tools through. */
export type StudioMcpClient = Pick<McpPool, "call" | "callOnce" | "database">;

// A connection is in Studio's reach when an agent of the source guild could
// inherit it: platform, this organisation, this guild, or a live member.
export async function reachableConnection(
  db: Queryable,
  orgId: string,
  guildId: string,
  connectionId: string,
): Promise<ConnectorLogin | null> {
  const connection = await getMcpConnection(db, connectionId);
  if (!connection) {
    return null;
  }
  const scope = connection.owner_scope;
  const ownerId = connection.owner_id === null || connection.owner_id === undefined ? null : String(connection.owner_id);
  let reachable = false;
  if (scope === "platform") {
    reachable = true;
  } else if (scope === "org") {
    reachable = ownerId === orgId;
  } else if (scope === "guild") {
    reachable = ownerId === guildId;
  } else if (scope === "agent" && ownerId) {
    const agent = await getAgent(db, ownerId);
    reachable = Boolean(agent && String(agent.guild_id) === guildId);
  }
  if (!reachable) {
    return null;
  }
  const server = await getMcpServer(db, connection.mcp_server_id);
  if (!server) {
    return null;
  }
  return { connection, server };
}

/** The session's log with `user`'s current request, which is none once the session's logins can no longer be used. */
export async function studioRequestLog(db: Queryable, session: StudioSessionRow, user: UserRow): Promise<RequestLog> {
  const log = await readRequestLog(db, { surface: "studio", id: session.id, org_id: session.org_id }, user);
  return session.status === "active" && session.source_guild_id ? log : { ...log, request: null };
}

/** Whether the coach may read through a login now. */
export type HoldsReadGrant = (login: ConnectorLogin) => boolean;

/** The logins the coach may read through in `user`'s current request: Notion's by that request's own grants, any other's by the session's. */
export async function sessionReadGrants(db: Queryable, session: StudioSessionRow, user: UserRow): Promise<HoldsReadGrant> {
  const live = (await getStudioSession(db, session.id)) ?? session;
  const log = await studioRequestLog(db, live, user);
  const granted = new Set(grantedConnectionIds(live));
  return ({ connection, server }) =>
    isPlatformNotion(server) ? readGrantSeq(log, connection) !== null : granted.has(connection.id);
}

/** The request the coach makes to read through a login: the widget the turn pauses on until the operator grants or declines it. */
export type StudioAccessWidget = {
  widget: typeof STUDIO_CONNECTION_ACCESS_WIDGET;
  await_operator: true;
  granted: false;
  connection: ConnectionSummary;
  reason: string;
  title: string;
};

/**
 * A login of the source guild as the operator lists it: whether the coach may read through it, how
 * long a grant lasts, and whether one can be given now. A Notion login is granted to one request, on
 * the access card that request has waiting.
 */
export type StudioConnection = Omit<ProjectedConnection, "tools"> & {
  granted: boolean;
  grant_lasts: "request" | "session";
  grantable: boolean;
  readable_tools: string[];
  tool_count: number;
};

/** What listing a session's logins reads through. */
export type SessionConnectionDeps = { db: Queryable; preview: PreviewDeps };

/** The source guild's logins, each with whether the session's coach holds a grant on it. */
export async function listSessionConnections(
  { db, preview }: SessionConnectionDeps,
  session: StudioSessionRow,
  user: UserRow,
): Promise<StudioConnection[]> {
  if (!session.source_guild_id) {
    return [];
  }
  const log = await studioRequestLog(db, session, user);
  const holdsGrant = await sessionReadGrants(db, session, user);
  const projected = await projectGuildConnections(
    preview,
    session.org_id,
    session.source_guild_id,
  );
  const listed: StudioConnection[] = [];
  for (const connection of projected) {
    const login = await reachableConnection(db, session.org_id, session.source_guild_id, connection.id);
    const perRequest = login !== null && isPlatformNotion(login.server);
    listed.push({
      id: connection.id,
      server: connection.server,
      owner_scope: connection.owner_scope,
      owner_id: connection.owner_id,
      account_hint: connection.account_hint,
      status: connection.status,
      granted: login !== null && holdsGrant(login),
      grant_lasts: perRequest ? "request" : "session",
      grantable: login?.connection.status === "connected" && (!perRequest || pendingCardSeq(log, login.connection) !== null),
      readable_tools: connection.tools.filter((tool) => tool.read_only).map((tool) => tool.name),
      tool_count: connection.tools.length,
    });
  }
  return listed;
}

/**
 * Lets the coach read through one login of the source guild; the session as it stands after. A Notion
 * login is granted on the current request's own access card, so without one waiting there is nothing
 * to grant: StudioConflictError.
 */
export async function grantSessionConnection(
  db: Queryable,
  session: StudioSessionRow,
  user: UserRow,
  connectionId: string,
): Promise<StudioSession> {
  const reach = session.source_guild_id
    ? await reachableConnection(db, session.org_id, session.source_guild_id, connectionId)
    : null;
  if (reach && isPlatformNotion(reach.server)) {
    return viewSession(await grantWaitingNotionCard(db, session, user, reach.connection));
  }
  const next = await grantedWith(db, session, connectionId);
  const updated = await updateStudioSession(
    db,
    session.id,
    { granted_connection_ids: next },
    new Date(),
  );
  return viewSession(updated ?? { ...session, granted_connection_ids: next });
}

/** Grants the access card the current request has waiting on the Notion login; a login the request already reads stays granted. */
async function grantWaitingNotionCard(
  db: Queryable,
  session: StudioSessionRow,
  user: UserRow,
  login: McpConnectionRow,
): Promise<StudioSessionRow> {
  return withLockedSession(db, session.id, async (client, locked) => {
    assertTakesGrants(locked);
    const log = await studioRequestLog(client, locked, user);
    if (readGrantSeq(log, login) !== null) {
      return locked;
    }
    const seq = pendingCardSeq(log, login);
    if (seq === null) {
      throw new StudioConflictError("Notion access is granted when the coach asks for it, one request at a time");
    }
    await answerNotionLogin(client, locked, user, { seq, connectionId: login.id, status: "granted" });
    return locked;
  });
}

/** Takes one login back from the coach in this session; the session as it stands after. */
export async function withdrawSessionConnection(
  db: Queryable,
  session: StudioSessionRow,
  user: UserRow,
  connectionId: string,
): Promise<StudioSession> {
  assertTakesGrants(session);
  const withdrawn = await withLockedSession(db, session.id, async (client, locked) => {
    const login = await getMcpConnection(client, connectionId);
    if (login) {
      await withdrawNotionCards(client, await studioRequestLog(client, locked, user), login);
    }
    const next = grantedConnectionIds(locked).filter((id) => id !== connectionId);
    return (await updateStudioSession(client, session.id, { granted_connection_ids: next }, new Date())) ?? locked;
  });
  return viewSession(withdrawn);
}

/** A session takes grants while it is active and its source guild is there. */
export function assertTakesGrants(session: StudioSessionRow): asserts session is LiveStudioSession {
  if (session.status !== "active") {
    throw new StudioConflictError("session is not active");
  }
  if (!session.source_guild_id) {
    throw new StudioUnprocessableError("source guild is gone");
  }
}

// The session's granted logins with one more. A grant must name a
// connected login the source guild can reach.
export async function grantedWith(
  db: Queryable,
  session: StudioSessionRow,
  connectionId: string,
): Promise<string[]> {
  assertTakesGrants(session);
  const current = grantedConnectionIds(session);
  const reach = await reachableConnection(
    db,
    session.org_id,
    session.source_guild_id,
    connectionId,
  );
  if (!reach) {
    throw new StudioUnprocessableError("connection is not reachable from the source guild");
  }
  if (reach.connection.status !== "connected") {
    throw new StudioUnprocessableError(`connection is ${String(reach.connection.status)}`);
  }
  return current.includes(connectionId) ? current : [...current, connectionId];
}

/** How an operator answered a login request, and who answered it. */
export type LoginAnswer = {
  status: "granted" | "declined";
  user: UserRow;
};

/**
 * The login request at `seq` of the session's log, read in `client` under the session's lock, which
 * serialises answers so a request is answered once; StudioConflictError when it is already answered.
 */
async function readPendingLogin(client: pg.PoolClient, sessionId: string, seq: number): Promise<LoginRecord> {
  const record = findLoginRecord(await getConversationMessage(client, "studio", sessionId, seq), seq);
  const status = loginStatus(record);
  if (status !== "pending") {
    throw new StudioConflictError(`login request is already ${status}`);
  }
  return record;
}

/** Keeps the answer, when it was given, and who gave it on the request's tool message. */
async function markLogin(
  client: pg.PoolClient,
  sessionId: string,
  record: LoginRecord,
  answer: LoginAnswer,
): Promise<void> {
  await updateConversationMessage(client, "studio", {
    session_id: sessionId,
    seq: record.seq,
    payload: record.payload,
    metadata: {
      ...record.metadata,
      access_status: answer.status,
      access_resolved_at: new Date().toISOString(),
      resolved_by_user_id: answer.user.id ?? null,
    },
  });
}

/** An operator's answer to the Notion access card at `seq`, which asks to read through `connectionId`. */
type NotionLoginAnswer = { seq: number; connectionId: string; status: LoginAnswer["status"] };

/** Keeps the answer to an unanswered Notion access card; StudioConflictError when its request, session or login has moved on. */
async function answerNotionLogin(
  client: pg.PoolClient,
  session: StudioSessionRow,
  user: UserRow,
  { seq, connectionId, status }: NotionLoginAnswer,
): Promise<void> {
  const current = await rereadOwnedSession(client, session, user);
  const reach = current?.source_guild_id
    ? await reachableConnection(client, current.org_id, current.source_guild_id, connectionId)
    : null;
  const login = reach?.connection.status === "connected" ? reach.connection : null;
  const log = await studioRequestLog(client, session, user);
  if (!(await answerNotionCard(client, log, { seq, login }, status))) {
    throw new StudioConflictError(NOTION_ACCESS_EXPIRED);
  }
}

/** Whether the login request asks to read the platform's Notion connector, whose access is bound to one request. */
async function asksForNotion(db: Queryable, record: LoginRecord): Promise<boolean> {
  const login = await getMcpConnection(db, record.connectionId);
  const server = await getMcpServer(db, login?.mcp_server_id ?? record.serverId);
  return record.bound || (server !== null && isPlatformNotion(server));
}

/** Grants the login request at `seq` of a live session's log as `user`: a Notion login to the request that asks, any other to the session. */
export async function grantLoginRequest(
  db: Queryable,
  session: StudioSessionRow,
  user: UserRow,
  seq: number,
): Promise<StudioSession> {
  assertLive(session);
  const granted = await withLockedSession(db, session.id, async (client, locked) => {
    const record = await readPendingLogin(client, session.id, seq);
    if (await asksForNotion(client, record)) {
      await answerNotionLogin(client, locked, user, { seq, connectionId: record.connectionId, status: "granted" });
      return locked;
    }
    await markLogin(client, session.id, record, { status: "granted", user });
    const next = await grantedWith(db, locked, record.connectionId);
    return (await updateStudioSession(client, session.id, { granted_connection_ids: next }, new Date())) ?? locked;
  });
  return viewSession(granted);
}

/** Declines the login request at `seq` of a live session's log as `user`; the session's logins stay as they are. */
export async function declineLoginRequest(
  db: Queryable,
  session: StudioSessionRow,
  user: UserRow,
  seq: number,
): Promise<StudioSession> {
  assertLive(session);
  const declined = await withLockedSession(db, session.id, async (client, locked) => {
    const record = await readPendingLogin(client, session.id, seq);
    if (await asksForNotion(client, record)) {
      await answerNotionLogin(client, locked, user, { seq, connectionId: record.connectionId, status: "declined" });
      return locked;
    }
    await markLogin(client, session.id, record, { status: "declined", user });
    return locked;
  });
  return viewSession(declined);
}
