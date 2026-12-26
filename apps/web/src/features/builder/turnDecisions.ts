import type { BuilderWidget } from "../../api/types/builder";
import type { StudioMessage } from "../../api/types/studio";
import { answered } from "../coach/coachRows";
import { batchReply, loginDecision, type RequestDecision } from "../coach/decisions";
import { notionWriteDecision } from "../coach/notionWriteModel";
import type { CoachTurn } from "../coach/useCarryOnWhenSettled";
import { widgetOf } from "./widgets";

/** Whether the server keeps a request's answer; any other request is answered by the operator's message. */
function isKept(widget: BuilderWidget): boolean {
  return widget.widget === "builder_connection_access" || widget.widget === "notion_write_proposal";
}

/** What the operator decided on a request, as the server keeps it; null while it is open. */
export function builderDecision(
  widget: BuilderWidget,
  metadata: StudioMessage["metadata"],
): RequestDecision | null {
  if (widget.widget === "notion_write_proposal") return notionWriteDecision(widget);
  const status = metadata?.access_status;
  if (widget.widget !== "builder_connection_access" || status === undefined) return null;
  return loginDecision(widget.connection, status === "granted");
}

/**
 * The logins and Notion writes the coach's latest turn waits on, and the one reply that answers
 * them. A question or connect card of the same turn is answered by its own message, so while one
 * is open there is no such reply.
 */
export function builderTurn(messages: readonly StudioMessage[]): CoachTurn {
  const waiting = messages.flatMap((message) => {
    const widget = widgetOf(message);
    if (!widget?.await_operator || answered(messages, message.seq)) return [];
    return [{ seq: message.seq, widget, decision: builderDecision(widget, message.metadata) }];
  });
  const kept = waiting.filter(({ widget }) => isKept(widget));
  return {
    key: kept[0]?.seq ?? null,
    open: waiting.filter(({ decision }) => decision === null).length,
    reply: kept.length ? batchReply(waiting.map(({ decision }) => decision)) : null,
  };
}
