// How a Studio session's operator decides the Notion writes its coach proposed. Reading through a
// login is never enough to write: each write is claimed, rechecked, and sent on its own.

import type { ConversationMessageRow } from "../db/conversations.js";
import type { Queryable } from "../db/pg.js";
import type { StudioSessionRow } from "../db/studio.js";
import type { UserRow } from "../db/users.js";
import type { ConnectorLogin } from "../mcp/pool.js";
import { showExpiredNotionCards } from "../notion-access/cards.js";
import { notionWriteHolds } from "../notion-writes/authority.js";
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
import { reachableConnection, studioRequestLog, type StudioMcpClient } from "./connections.js";
import { StudioUnprocessableError } from "./errors.js";
import { withLockedSession } from "./session-lock.js";
import { listSessionMessages, rereadOwnedSession } from "./session.js";

/** What deciding a Studio session's Notion writes reads and sends through. */
export type StudioNotionDeps = { db: Queryable; mcp: StudioMcpClient | null };

/** The proposal's login while it can still be written through, everything the operator's approval rests on read again; null otherwise. */
async function writableLogin(db: Queryable, proposal: NotionWriteProposal, orgId: string, user: UserRow): Promise<ConnectorLogin | null> {
  const session = await rereadOwnedSession(db, { id: proposal.session_id, org_id: orgId }, user);
  if (!session?.source_guild_id) {
    return null;
  }
  const login = await reachableConnection(db, orgId, session.source_guild_id, proposal.connection.id);
  if (!login || !notionWriteHolds(proposal, await studioRequestLog(db, session, user), login.connection)) {
    return null;
  }
  return (await notionWriteRefusal(db, login, proposal.write)) === null ? login : null;
}

/**
 * Allows the write proposed at `seq` once: checks its authority and claims it under the session's
 * lock, sends it, and keeps how it ended. A write without authority expires, and nothing is sent.
 */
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
  const { proposal, login } = await withLockedSession(db, session.id, async (client) => {
    const claimed = await claimNotionWrite(client, key, { userId: user.id, at: new Date() });
    const writable = await writableLogin(client, claimed, session.org_id, user);
    return writable
      ? { proposal: claimed, login: writable }
      : { proposal: await settleNotionWrite(client, key, ACCESS_UNAVAILABLE), login: null };
  });
  if (login === null) {
    return proposal;
  }
  const settlement = await sendNotionWrite(mcp, login, proposal.write);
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

/** The session's conversation as `user` reads it, the Notion requests and writes that can no longer be decided shown expired. */
export async function readStudioConversation(
  db: Queryable,
  session: StudioSessionRow,
  user: UserRow,
): Promise<ConversationMessageRow[]> {
  const log = await studioRequestLog(db, session, user);
  const open = openNotionWrites("studio", log.messages);
  const writable = new Set<number>();
  for (const proposal of open) {
    if (await writableLogin(db, proposal, session.org_id, user)) {
      writable.add(proposal.seq);
    }
  }
  const lapses = lapsesOf(open, writable, new Date());
  if (lapses.length === 0) {
    return showExpiredNotionCards(db, log);
  }
  await withLockedSession(db, session.id, (client) =>
    closeLapsedNotionWrites(client, { surface: "studio", sessionId: session.id }, lapses),
  );
  return showExpiredNotionCards(db, { ...log, messages: await listSessionMessages(db, session.id) });
}
