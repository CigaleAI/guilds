// The reply that carries the Builder's coach on once the operator decided its cards.

import type pg from "pg";
import { ConversationConflictError } from "../conversation/errors.js";
import type { BuilderSessionRow } from "../db/builder.js";
import type { UserRow } from "../db/users.js";
import { showExpiredNotionCards } from "../notion-access/cards.js";
import { cardStanding, lastTurnCards } from "../notion-writes/continuation.js";
import { replyToCards } from "../notion-writes/decision-lines.js";
import { builderRequestLog } from "./connections.js";

const NO_SESSION_GRANTS: ReadonlySet<string> = new Set();

/**
 * The reply to the last turn's cards, read in `client` under the session's lock;
 * ConversationConflictError while one waits, and when none was decided since the operator's last message.
 */
export async function builderContinuationReply(client: pg.PoolClient, session: BuilderSessionRow, user: UserRow): Promise<string> {
  const log = await builderRequestLog(client, session, user);
  const messages = await showExpiredNotionCards(client, log);
  const answer = replyToCards(lastTurnCards(messages).map((message) => cardStanding("builder", message, NO_SESSION_GRANTS)));
  if ("refusal" in answer) {
    throw new ConversationConflictError(answer.refusal);
  }
  return answer.reply;
}
