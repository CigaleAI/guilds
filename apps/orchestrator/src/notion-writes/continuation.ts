// Which messages of a coach session go on with the operator's request instead of making a new one.

import { Type } from "typebox";
import type { ConversationMessageRow } from "../db/conversations.js";
import type { ConversationMessageSource } from "../db/schema/index.js";
import { matchingJson } from "../lib/decode.js";
import { NOTION_WRITE_WIDGET } from "./proposal.js";

/** How an operator's message reaches a coach session: typed as a new request, or sent by the app once a card is decided. */
export type OperatorMessageSource = Extract<ConversationMessageSource, "ui" | "continuation">;

const WriteState = Type.Object({ widget: Type.Literal(NOTION_WRITE_WIDGET), state: Type.String() });

/** Whether a tool message holds a card that is no longer waiting on the operator: an edit, a login request, or a Notion write. */
function isDecided({ payload, metadata }: ConversationMessageRow): boolean {
  if (payload.role !== "tool") {
    return false;
  }
  if (metadata.edit_status ?? metadata.access_status ?? metadata.notion_access) {
    return true;
  }
  const write = matchingJson(WriteState, payload.content);
  return write !== null && write.state !== "pending";
}

/**
 * The source a message sent as `source` is kept with: it continues a request only when a card of the
 * last turn was decided. `decidedSeqs` are the cards whose decision is stored outside their message.
 */
export function messageSource(
  source: OperatorMessageSource,
  messages: ConversationMessageRow[],
  decidedSeqs: ReadonlySet<number> = new Set(),
): OperatorMessageSource {
  const lastTurn = messages.slice(messages.findLastIndex(({ payload }) => payload.role === "user") + 1);
  const continues = lastTurn.some((message) => isDecided(message) || decidedSeqs.has(message.seq));
  return source === "continuation" && continues ? "continuation" : "ui";
}
