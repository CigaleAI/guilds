// How a Builder session's coach proposes Notion writes and its operator decides them. A read grant
// never permits a write: each write is claimed, rechecked, and sent on its own.

import { ConversationError } from "../conversation/errors.js";
import type { BuilderSessionRow } from "../db/builder.js";
import { listConversationMessages, type ConversationMessageRow } from "../db/conversations.js";
import type { Queryable } from "../db/pg.js";
import type { UserRow } from "../db/users.js";
import type { ConnectorLogin } from "../mcp/pool.js";
import { showExpiredNotionCards } from "../notion-access/cards.js";
import { notionWriteHolds, notionWriteOrigin } from "../notion-writes/authority.js";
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
  type NotionWriteProposal,
} from "../notion-writes/proposal.js";
import { notionWriteRefusal, sendNotionWrite } from "../notion-writes/remote.js";
import {
  builderAccessRequired,
  builderRequestLog,
  eligibleLogin,
  requireEligibleLogin,
  type BuilderAccessRequired,
  type BuilderReadDeps,
} from "./connections.js";
import { rereadOwnedBuilderSession, withLockedBuilderSession } from "./session.js";
import type { BuilderSessionCall } from "./tools.js";

/** Proposes one Notion write on a login the current request already reads through. */
export async function proposeBuilderNotionWrite(
  db: Queryable,
  call: BuilderSessionCall,
  input: NotionWriteArguments,
): Promise<NotionWriteProposal | BuilderAccessRequired> {
  const login = await requireEligibleLogin(db, call.session, call.user, input.connection_id);
  const origin = notionWriteOrigin(await builderRequestLog(db, call.session, call.user), login.connection, {
    seq: call.messageSeq,
    generation: call.generation,
  });
  return origin === null ? builderAccessRequired(login) : proposeNotionWrite(db, origin, login, input);
}

/** The proposal's login while it can still be written through, everything the operator's approval rests on read again; null otherwise. */
async function writableLogin(
  db: Queryable,
  proposal: NotionWriteProposal,
  orgId: string,
  user: UserRow,
): Promise<ConnectorLogin | null> {
  const session = await rereadOwnedBuilderSession(db, { id: proposal.session_id, org_id: orgId }, user);
  const login = session && (await eligibleLogin(db, orgId, proposal.connection.id));
  if (!login || !notionWriteHolds(proposal, await builderRequestLog(db, session, user), login.connection)) {
    return null;
  }
  return (await notionWriteRefusal(db, login, proposal.write)) === null ? login : null;
}

/**
 * Allows the write proposed at `seq` once: checks its authority and claims it under the session's
 * lock, sends it, and keeps how it ended. A write without authority expires, and nothing is sent.
 */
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
  const { proposal, login } = await withLockedBuilderSession(db, session.id, async (client) => {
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

/** The session's conversation as `user` reads it, the Notion requests and writes that can no longer be decided shown expired. */
export async function readBuilderConversation(
  db: Queryable,
  session: BuilderSessionRow,
  user: UserRow,
): Promise<ConversationMessageRow[]> {
  const log = await builderRequestLog(db, session, user);
  const open = openNotionWrites("builder", log.messages);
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
  await withLockedBuilderSession(db, session.id, (client) =>
    closeLapsedNotionWrites(client, { surface: "builder", sessionId: session.id }, lapses),
  );
  return showExpiredNotionCards(db, { ...log, messages: await listConversationMessages(db, "builder", session.id) });
}
