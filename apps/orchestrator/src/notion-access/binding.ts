// What a Notion card of a coach session is bound to: the operator's request it was made in, whose
// session that is, and the sign-in of its login. The card has authority only while all of it holds.

import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import { listConversationMessages, type ConversationKind, type ConversationMessageRow } from "../db/conversations.js";
import type { McpConnectionRow } from "../db/mcp.js";
import type { Queryable } from "../db/pg.js";
import type { UserRow } from "../db/users.js";

/** The version of the Notion access cards, grants and write proposals that are bound to a request and a login's generation. */
export const NOTION_AUTHORITY_VERSION = 2;

/** What a Notion card is bound to, as its message keeps it. `login_generation` is the digest of the login's. */
export const NotionBinding = Type.Object({
  surface: Type.Union([Type.Literal("studio"), Type.Literal("builder")]),
  session_id: Type.String(),
  seq: Type.Number(),
  request_seq: Type.Number(),
  org_id: Type.String(),
  requested_by_user_id: Type.String(),
  login_generation: Type.String(),
});
export type NotionBinding = Static<typeof NotionBinding>;

/** The operator's current request in a coach session: the message that made it, and whose it is. */
export type NotionRequest = Omit<NotionBinding, "seq" | "login_generation">;

/** The session a request is read in, whichever coach's it is. */
export type NotionSession = { surface: ConversationKind; id: string; org_id: string };

/** A session's log, and the operator's current request in it: null when there is none that logins can be read for. */
export type RequestLog = { surface: ConversationKind; request: NotionRequest | null; messages: ConversationMessageRow[] };

/** The seq of the message that made the current request: the latest from the operator that neither pins evidence nor continues an earlier request. */
export function currentRequestSeq(messages: ConversationMessageRow[]): number | null {
  const latest = messages.findLast(
    ({ payload, metadata }) =>
      payload.role === "user" && metadata.source !== "continuation" && metadata.source !== "studio_focus",
  );
  return latest?.seq ?? null;
}

/** The session's log as it stands, with `user`'s current request in it; null before the first one. */
export async function readRequestLog(db: Queryable, session: NotionSession, user: Pick<UserRow, "id">): Promise<RequestLog> {
  const { surface } = session;
  const messages = await listConversationMessages(db, surface, session.id);
  const requestSeq = currentRequestSeq(messages);
  if (requestSeq === null) {
    return { surface, request: null, messages };
  }
  const request = {
    surface,
    session_id: session.id,
    request_seq: requestSeq,
    org_id: session.org_id,
    requested_by_user_id: user.id,
  };
  return { surface, request, messages };
}

/** A login's generation as a card names it. The card reaches the browser and the model, and the generation does not. */
export function loginGenerationDigest(login: Pick<McpConnectionRow, "login_generation">): string {
  return createHash("sha256").update(login.login_generation).digest("hex");
}

/** What a card at `seq` of the session's log is bound to when `request` asks for it on `login`. */
export function bindNotionCard(
  request: NotionRequest,
  login: Pick<McpConnectionRow, "login_generation">,
  seq: number,
): NotionBinding {
  return { ...request, seq, login_generation: loginGenerationDigest(login) };
}

/** Whether `binding` still holds: made in `request`, by its operator, on the sign-in `login` has now. */
export function bindingHolds(
  binding: NotionBinding,
  request: NotionRequest | null,
  login: Pick<McpConnectionRow, "login_generation">,
): boolean {
  return (
    request !== null &&
    binding.surface === request.surface &&
    binding.session_id === request.session_id &&
    binding.request_seq === request.request_seq &&
    binding.org_id === request.org_id &&
    binding.requested_by_user_id === request.requested_by_user_id &&
    binding.login_generation === loginGenerationDigest(login)
  );
}
