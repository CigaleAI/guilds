// The cards a coach's last turn left for the operator, and where the ones both coaches make stand.
// The message that goes on with the operator's request is written from them, never by the client.

import { Type } from "typebox";
import type { ConversationKind, ConversationMessageRow } from "../db/conversations.js";
import type { ToolMessage } from "../db/schema/index.js";
import { matchingJson } from "../lib/decode.js";
import { accessCard } from "../notion-access/cards.js";
import { loginDecision, NamedLogin, notionWriteStanding, WAITING, type CardStanding } from "./decision-lines.js";
import { storedNotionWrite } from "./ledger.js";

/** What a continuation that carries text is refused with. */
export const CONTINUATION_CARRIES_TEXT = "a continuation carries no content; send the text as a message of its own";

const AwaitsOperator = Type.Object({ await_operator: Type.Literal(true) });

/** A tool message that paused the turn on the operator. */
export type CardMessage = ConversationMessageRow & { payload: ToolMessage };

function isCard(message: ConversationMessageRow): message is CardMessage {
  return message.payload.role === "tool" && matchingJson(AwaitsOperator, message.payload.content) !== null;
}

/** The cards after the operator's last message. A continuation is such a message, so a turn already continued has none. */
export function lastTurnCards(messages: ConversationMessageRow[]): CardMessage[] {
  return messages.slice(messages.findLastIndex(({ payload }) => payload.role === "user") + 1).filter(isCard);
}

/**
 * Where a login or Notion write card stands. `sessionGrants` are the logins granted to the whole
 * session, which answer a card not bound to a request. Any other card waits: its answer is a message
 * of the operator's own.
 */
export function cardStanding(
  surface: ConversationKind,
  message: CardMessage,
  sessionGrants: ReadonlySet<string>,
): CardStanding {
  const write = storedNotionWrite(surface, message);
  if (write) {
    return notionWriteStanding(write.proposal);
  }
  const card = accessCard(surface, message);
  const login = matchingJson(NamedLogin, message.payload.content);
  if (!card || !login) {
    return WAITING;
  }
  const inSession = card.version === undefined && sessionGrants.has(card.connection.id);
  const { notion_access: bound, access_status: kept } = message.metadata;
  const answer = bound?.status ?? kept ?? (inSession ? "granted" : null);
  return answer === null ? WAITING : loginDecision(login, answer);
}
