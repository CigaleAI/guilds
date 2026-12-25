// How a Studio session's operator decides the Notion writes its coach proposed. Reading through a
// login is never enough to write: each write is claimed, rechecked, and sent on its own.

import { getMembership } from "../db/orgs.js";
import type { ConversationMessageRow } from "../db/conversations.js";
import type { Queryable } from "../db/pg.js";
import type { StudioSessionRow } from "../db/studio.js";
import type { UserRow } from "../db/users.js";
import type { ConnectorLogin } from "../mcp/pool.js";
import {
  claimNotionWrite,
  closeLapsedNotionWrites,
  declineNotionWrite,
  lapsesOf,
  openNotionWrites,
  settleNotionWrite,
} from "../notion-writes/ledger.js";
import { ACCESS_UNAVAILABLE, type NotionWriteProposal } from "../notion-writes/proposal.js";
import { notionWriteRefusal, sendNotionWrite } from "../notion-writes/remote.js";
import { reachableConnection, type StudioMcpClient } from "./connections.js";
import { StudioNotFoundError, StudioUnprocessableError } from "./errors.js";
import { withLockedSession } from "./session-lock.js";
import { grantedConnectionIds, listSessionMessages, readOwnedSession } from "./session.js";

/** What deciding a Studio session's Notion writes reads and sends through. */
export type StudioNotionDeps = { db: Queryable; mcp: StudioMcpClient | null };

/** The session as it stands now, or null when `user` can no longer act on it. */
async function rereadOwnedSession(db: Queryable, sessionId: string, orgId: string, user: UserRow): Promise<StudioSessionRow | null> {
  const org = await getMembership(db, orgId, user.id);
  if (org === null) {
    return null;
  }
  try {
    return await readOwnedSession(db, sessionId, user, org);
  } catch (error) {
    if (error instanceof StudioNotFoundError) {
      return null;
    }
    throw error;
  }
}

/** The proposal's login while it can still be written through, everything the operator's approval rests on read again; null otherwise. */
async function writableLogin(db: Queryable, proposal: NotionWriteProposal, orgId: string, user: UserRow): Promise<ConnectorLogin | null> {
  const session = await rereadOwnedSession(db, proposal.session_id, orgId, user);
  const connectionId = proposal.connection.id;
  if (session?.status !== "active" || !session.source_guild_id || !grantedConnectionIds(session).includes(connectionId)) {
    return null;
  }
  const login = await reachableConnection(db, orgId, session.source_guild_id, connectionId);
  return login && (await notionWriteRefusal(db, login, proposal.write)) === null ? login : null;
}

/** Allows the write proposed at `seq` once: claims it, rechecks its access, sends it, and keeps how it ended. */
export async function allowStudioNotionWrite(
  deps: StudioNotionDeps,
  session: StudioSessionRow,
  user: UserRow,
  seq: number,
): Promise<NotionWriteProposal> {
  const { db, mcp } = deps;
  if (!mcp) {
    throw new StudioUnprocessableError("connection tools are unavailable");
  }
  const key = { surface: "studio", sessionId: session.id, seq } as const;
  const claimed = await withLockedSession(db, session.id, (client) =>
    claimNotionWrite(client, key, { userId: user.id, at: new Date() }),
  );
  const login = await writableLogin(db, claimed, session.org_id, user);
  const settlement = login ? await sendNotionWrite(mcp, login, claimed.write) : ACCESS_UNAVAILABLE;
  return withLockedSession(db, session.id, (client) => settleNotionWrite(client, key, settlement));
}

/** Declines the write proposed at `seq`; nothing is sent. */
export async function declineStudioNotionWrite(
  db: Queryable,
  session: StudioSessionRow,
  user: UserRow,
  seq: number,
): Promise<NotionWriteProposal> {
  return withLockedSession(db, session.id, (client) =>
    declineNotionWrite(client, { surface: "studio", sessionId: session.id, seq }, { userId: user.id, at: new Date() }),
  );
}

/** The session's conversation as `user` reads it, the Notion writes that can no longer be decided closed first. */
export async function readStudioConversation(
  db: Queryable,
  session: StudioSessionRow,
  user: UserRow,
): Promise<ConversationMessageRow[]> {
  const messages = await listSessionMessages(db, session.id);
  const open = openNotionWrites("studio", messages);
  const writable = new Set<number>();
  for (const proposal of open) {
    if (await writableLogin(db, proposal, session.org_id, user)) {
      writable.add(proposal.seq);
    }
  }
  const lapses = lapsesOf(open, writable, new Date());
  if (lapses.length === 0) {
    return messages;
  }
  await withLockedSession(db, session.id, (client) =>
    closeLapsedNotionWrites(client, { surface: "studio", sessionId: session.id }, lapses),
  );
  return listSessionMessages(db, session.id);
}
