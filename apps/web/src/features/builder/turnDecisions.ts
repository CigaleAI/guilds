import type { BuilderWidget } from "../../api/types/builder";
import type { StudioMessage } from "../../api/types/studio";
import { answered } from "../coach/coachRows";
import {
  isTurnReady,
  loginAnswer,
  loginStanding,
  openStanding,
  type RequestStanding,
} from "../coach/decisions";
import { notionWriteStanding } from "../coach/notionWriteModel";
import type { CoachTurn } from "../coach/useCarryOnWhenSettled";
import { widgetOf } from "./widgets";

/** Whether the server keeps a request's answer; any other request is answered by the operator's message. */
function isKept(widget: BuilderWidget): boolean {
  return widget.widget === "builder_connection_access" || widget.widget === "notion_write_proposal";
}

/** Where a request stands by what the server keeps on it; a question or connect card stays open. */
function builderStanding(
  widget: BuilderWidget,
  metadata: StudioMessage["metadata"],
): RequestStanding {
  if (widget.widget === "notion_write_proposal") return notionWriteStanding(widget.state);
  if (widget.widget !== "builder_connection_access") return openStanding;
  return loginStanding(loginAnswer(metadata));
}

/**
 * The logins and Notion writes of the coach's latest turn, and whether the coach can continue. A
 * question or connect card of the same turn is answered by its own message, so the turn is not
 * ready while it holds one.
 */
export function builderTurn(messages: readonly StudioMessage[]): CoachTurn {
  const waiting = messages.flatMap((message) => {
    const widget = widgetOf(message);
    if (!widget?.await_operator || answered(messages, message.seq)) return [];
    return [{ seq: message.seq, widget, state: builderStanding(widget, message.metadata).state }];
  });
  const kept = waiting.filter(({ widget }) => isKept(widget));
  return {
    key: kept[0]?.seq ?? null,
    open: waiting.filter(({ state }) => state !== "decided").length,
    ready: isTurnReady(waiting),
  };
}
