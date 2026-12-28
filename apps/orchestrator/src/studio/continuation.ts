// The reply that carries Studio's coach on once the operator decided its cards.

import type pg from "pg";
import { listStudioDrafts, type StudioDraftRow, type StudioSessionRow } from "../db/studio.js";
import type { ConversationMessageMetadata } from "../db/schema/index.js";
import type { UserRow } from "../db/users.js";
import { showExpiredNotionCards } from "../notion-access/cards.js";
import { cardStanding, lastTurnCards } from "../notion-writes/continuation.js";
import { replyToCards, WAITING, type CardStanding } from "../notion-writes/decision-lines.js";
import { studioRequestLog } from "./connections.js";
import { parseEditWidget, type StudioEdit } from "./edit-request.js";
import { StudioConflictError } from "./errors.js";
import { grantedConnectionIds } from "./session.js";

/** What an edit changes, in words: "wallet · Memory", "wallet · access", a note's title, "degen · about", "leads · table". */
function editTargetLabel(edit: StudioEdit): string {
  switch (edit.kind) {
    case "memory":
      return `${edit.target.agent_name} · Memory`;
    case "access":
      return `${edit.target.agent_name} · access`;
    case "routine":
      return `${edit.target.agent_name} · ${edit.target.description || "routine"}`;
    case "collection":
      return `${edit.target.name} · table`;
    case "note":
      return edit.target.title || edit.target.display_path.split("/").pop() || "note";
    case "guild":
      return `${edit.target.guild_name} · ${edit.fields.join(" + ")}`;
  }
}

/** Where an edit request stands, by the answer kept beside it. */
export function editStanding(edit: StudioEdit, status: ConversationMessageMetadata["edit_status"]): CardStanding {
  if (status === undefined) {
    return WAITING;
  }
  const accepted = status === "applied";
  return { state: "decided", accepted, line: `${accepted ? "Applied" : "Declined"} the edit to ${editTargetLabel(edit)}.` };
}

/**
 * Where a Task draft stands, by its newest version: the coach's own, or the last the operator made
 * of it. `versions` are the drafts of one card, at least one.
 */
export function draftStanding(versions: StudioDraftRow[]): CardStanding {
  const [head, ...earlier] = versions.toSorted((a, b) => b.draft_number - a.draft_number);
  if (!head || head.status === "draft" || head.status === "conflicted") {
    return WAITING;
  }
  if (head.status === "superseded") {
    return { state: "replaced" };
  }
  const agent = head.target_snapshot.name;
  if (head.status === "discarded") {
    return { state: "decided", accepted: false, line: `Discarded the draft for ${agent}.` };
  }
  const published = earlier.length > 0 ? "Edited and published" : "Published";
  return { state: "decided", accepted: true, line: `${published} the draft for ${agent}.` };
}

/**
 * The reply to the last turn's cards, read in `client` under the session's lock;
 * StudioConflictError while one waits, and when none was decided since the operator's last message.
 */
export async function studioContinuationReply(client: pg.PoolClient, session: StudioSessionRow, user: UserRow): Promise<string> {
  const messages = await showExpiredNotionCards(client, await studioRequestLog(client, session, user));
  const drafts = await listStudioDrafts(client, session.id);
  const sessionGrants = new Set(grantedConnectionIds(session));
  const cards = lastTurnCards(messages).map((message) => {
    const versions = drafts.filter((draft) => draft.created_message_seq === message.seq);
    if (versions.length > 0) {
      return draftStanding(versions);
    }
    const widget = parseEditWidget(message.payload.content);
    return widget ? editStanding(widget.edit, message.metadata.edit_status) : cardStanding("studio", message, sessionGrants);
  });
  const answer = replyToCards(cards);
  if ("refusal" in answer) {
    throw new StudioConflictError(answer.refusal);
  }
  return answer.reply;
}
