// How a Builder session's coach proposes Notion writes and its operator decides them. A read grant
// never permits a write: each write is claimed, rechecked, and sent on its own.

import { ConversationError } from "../conversation/errors.js";
import type { BuilderSessionRow } from "../db/builder.js";
import { listConversationMessages, type ConversationMessageRow } from "../db/conversations.js";
import { getMembership } from "../db/orgs.js";
import type { Queryable } from "../db/pg.js";
import type { UserRow } from "../db/users.js";
import type { ConnectorLogin } from "../mcp/pool.js";
import {
  claimNotionWrite,
  closeLapsedNotionWrites,
  declineNotionWrite,
  lapsesOf,
  openNotionWrites,
  proposeNotionWrite,
  settleNotionWrite,
} from "../notion-writes/ledger.js";
import {
  ACCESS_UNAVAILABLE,
  type NotionWriteArguments,
  type NotionWriteOrigin,
  type NotionWriteProposal,
} from "../notion-writes/proposal.js";
import { notionWriteRefusal, sendNotionWrite } from "../notion-writes/remote.js";
import {
  builderAccessRequired,
  grantedLogin,
  holdsReadGrant,
  requireEligibleLogin,
  type BuilderAccessRequired,
  type BuilderReadDeps,
} from "./connections.js";
import { readOwnedBuilderSession, withLockedBuilderSession } from "./session.js";

/** Proposes one Notion write on a login the session already reads through. */
export async function proposeBuilderNotionWrite(
  db: Queryable,
  session: BuilderSessionRow,
  origin: Omit<NotionWriteOrigin, "surface" | "session_id">,
  input: NotionWriteArguments,
): Promise<NotionWriteProposal | BuilderAccessRequired> {
  const login = await requireEligibleLogin(db, session, input.connection_id);
  if (!(await holdsReadGrant(db, session.id, input.connection_id))) {
    return builderAccessRequired(login);
  }
  return proposeNotionWrite(db, { ...origin, surface: "builder", session_id: session.id }, login, input);
}

/** The session as it stands now, or null when `user` can no longer act on it. */
async function rereadOwnedBuilderSession(
  db: Queryable,
  sessionId: string,
  orgId: string,
  user: UserRow,
): Promise<BuilderSessionRow | null> {
  if ((await getMembership(db, orgId, user.id)) === null) {
    return null;
  }
  try {
    return await readOwnedBuilderSession(db, sessionId, user.id, orgId);
  } catch (error) {
    if (error instanceof ConversationError) {
      return null;
    }
    throw error;
  }
}

/** The proposal's login while it can still be written through, everything the operator's approval rests on read again; null otherwise. */
async function writableLogin(
  db: Queryable,
  proposal: NotionWriteProposal,
  orgId: string,
  user: UserRow,
): Promise<ConnectorLogin | null> {
  const session = await rereadOwnedBuilderSession(db, proposal.session_id, orgId, user);
  const login = session && (await grantedLogin(db, session, proposal.connection.id));
  return login && (await notionWriteRefusal(db, login, proposal.write)) === null ? login : null;
}

/** Allows the write proposed at `seq` once: claims it, rechecks its access, sends it, and keeps how it ended. */
export async function allowBuilderNotionWrite(
  deps: BuilderReadDeps,
  session: BuilderSessionRow,
  user: UserRow,
  seq: number,
): Promise<NotionWriteProposal> {
  const { db, mcp } = deps;
  if (!mcp) {
    throw new ConversationError(422, "connection tools are unavailable");
  }
  const key = { surface: "builder", sessionId: session.id, seq } as const;
  const claimed = await withLockedBuilderSession(db, session.id, (client) =>
    claimNotionWrite(client, key, { userId: user.id, at: new Date() }),
  );
  const login = await writableLogin(db, claimed, session.org_id, user);
  const settlement = login ? await sendNotionWrite(mcp, login, claimed.write) : ACCESS_UNAVAILABLE;
  return withLockedBuilderSession(db, session.id, (client) => settleNotionWrite(client, key, settlement));
}

/** Declines the write proposed at `seq`; nothing is sent. */
export async function declineBuilderNotionWrite(
  db: Queryable,
  session: BuilderSessionRow,
  user: UserRow,
  seq: number,
): Promise<NotionWriteProposal> {
  return withLockedBuilderSession(db, session.id, (client) =>
    declineNotionWrite(client, { surface: "builder", sessionId: session.id, seq }, { userId: user.id, at: new Date() }),
  );
}

/** The session's conversation as `user` reads it, the Notion writes that can no longer be decided closed first. */
export async function readBuilderConversation(
  db: Queryable,
  session: BuilderSessionRow,
  user: UserRow,
): Promise<ConversationMessageRow[]> {
  const messages = await listConversationMessages(db, "builder", session.id);
  const open = openNotionWrites("builder", messages);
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
  await withLockedBuilderSession(db, session.id, (client) =>
    closeLapsedNotionWrites(client, { surface: "builder", sessionId: session.id }, lapses),
  );
  return listConversationMessages(db, "builder", session.id);
}
