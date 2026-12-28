// The Notion read access cards in a coach session's log: what one asks for, whether it is granted now,
// and the operator's answer. An answer is kept under the session's lock, which the caller holds.

import type pg from "pg";
import { Type, type Static } from "typebox";
import { getMcpServer, isPlatformNotion } from "../connectors/servers.js";
import { updateConversationMessage, type ConversationKind, type ConversationMessageRow } from "../db/conversations.js";
import { getMcpConnection, type McpConnectionRow } from "../db/mcp.js";
import type { Queryable } from "../db/pg.js";
import type { NotionAccessMetadata } from "../db/schema/index.js";
import { matchingJson } from "../lib/decode.js";
import {
  bindingHolds,
  bindNotionCard,
  NOTION_AUTHORITY_VERSION,
  NotionBinding,
  type NotionRequest,
  type RequestLog,
} from "./binding.js";

/** The tool each coach asks for read access with; its results are the only access cards of that coach's sessions. */
export const ACCESS_REQUEST_TOOLS: Record<ConversationKind, string> = {
  studio: "studio_request_connection_access",
  builder: "builder_request_connection_access",
};

/** What the operator is told when a card's request, session or login is no longer the one it was made for. */
export const NOTION_ACCESS_EXPIRED = "access request has expired; ask the coach again";

/** What reading an access card needs of it: the login it names, and its version when it is bound to a request. */
const AccessCard = Type.Object({
  widget: Type.Union([Type.Literal("studio_connection_access"), Type.Literal("builder_connection_access")]),
  version: Type.Optional(Type.Number()),
  connection: Type.Object({ id: Type.String(), server: Type.Object({ id: Type.String() }) }),
});
type AccessCard = Static<typeof AccessCard>;

/** What a card on a Notion login keeps beside what the operator reads: its binding, and the version that has one. */
const BoundCard = Type.Object({ ...NotionBinding.properties, version: Type.Literal(NOTION_AUTHORITY_VERSION) });
export type BoundCard = Static<typeof BoundCard>;

/** The binding of the access card `request` makes at `seq` on `login`. */
export function boundCard(request: NotionRequest, login: McpConnectionRow, seq: number): BoundCard {
  return { version: NOTION_AUTHORITY_VERSION, ...bindNotionCard(request, login, seq) };
}

/** The access card `message` holds, or null when it holds none. */
export function accessCard(surface: ConversationKind, message: ConversationMessageRow): AccessCard | null {
  return message.payload.role === "tool" && message.metadata.tool_name === ACCESS_REQUEST_TOOLS[surface]
    ? matchingJson(AccessCard, message.payload.content)
    : null;
}

/** Whether the operator answered the card in `message`. */
function isAnswered({ metadata }: ConversationMessageRow): boolean {
  return metadata.notion_access !== undefined || metadata.access_status !== undefined;
}

/** Whether the card in `message` is bound to `request` and to the sign-in `login` has now. */
function cardHolds(message: ConversationMessageRow, request: NotionRequest | null, login: McpConnectionRow): boolean {
  const binding = message.payload.role === "tool" ? matchingJson(BoundCard, message.payload.content) : null;
  return binding !== null && binding.seq === message.seq && bindingHolds(binding, request, login);
}

/** The access cards on `login` that hold in the current request, oldest first. */
function currentCards({ surface, request, messages }: RequestLog, login: McpConnectionRow): ConversationMessageRow[] {
  return messages.filter(
    (message) => accessCard(surface, message)?.connection.id === login.id && cardHolds(message, request, login),
  );
}

/** The seq of the card that lets the current request read through `login`; null when none does. */
export function readGrantSeq(log: RequestLog, login: McpConnectionRow): number | null {
  const granted = currentCards(log, login).findLast(
    ({ metadata }) =>
      metadata.notion_access?.version === NOTION_AUTHORITY_VERSION &&
      metadata.notion_access.status === "granted" &&
      metadata.notion_access.decided_by_user_id === log.request?.requested_by_user_id,
  );
  return granted?.seq ?? null;
}

/** The seq of the card on `login` the operator has not answered in the current request; null when there is none. */
export function pendingCardSeq(log: RequestLog, login: McpConnectionRow): number | null {
  return currentCards(log, login).findLast(({ metadata }) => metadata.notion_access === undefined)?.seq ?? null;
}

async function keepNotionAnswer(
  client: pg.PoolClient,
  request: NotionRequest,
  message: ConversationMessageRow,
  status: Exclude<NotionAccessMetadata["status"], "expired">,
): Promise<void> {
  await updateConversationMessage(client, request.surface, {
    session_id: message.session_id,
    seq: message.seq,
    payload: message.payload,
    metadata: {
      ...message.metadata,
      notion_access: {
        version: NOTION_AUTHORITY_VERSION,
        status,
        decided_by_user_id: request.requested_by_user_id,
        decided_at: new Date().toISOString(),
      },
    },
  });
}

/** The access card the operator answers: where it is, and the login it names when that is still there. */
export type AnsweredCard = { seq: number; login: McpConnectionRow | null };

/** Keeps the operator's answer to the access card at `seq` on `login`, and says whether it did: only while the card holds and has none. */
export async function answerNotionCard(
  client: pg.PoolClient,
  log: RequestLog,
  card: AnsweredCard,
  status: "granted" | "declined",
): Promise<boolean> {
  const held = card.login === null ? [] : currentCards(log, card.login);
  const message = held.find((row) => row.seq === card.seq && !isAnswered(row));
  if (log.request === null || !message) {
    return false;
  }
  await keepNotionAnswer(client, log.request, message, status);
  return true;
}

/** Takes `login` back from the current request: its cards are withdrawn, and a write proposed under one has no authority again. */
export async function withdrawNotionCards(client: pg.PoolClient, log: RequestLog, login: McpConnectionRow): Promise<void> {
  for (const message of currentCards(log, login)) {
    const status = message.metadata.notion_access?.status;
    if (log.request !== null && (status === undefined || status === "granted")) {
      await keepNotionAnswer(client, log.request, message, "withdrawn");
    }
  }
}

/** Whether the unanswered card in `message` asks to read a Notion login and can no longer be granted. */
async function hasExpired(db: Queryable, log: RequestLog, message: ConversationMessageRow, card: AccessCard): Promise<boolean> {
  const server = await getMcpServer(db, card.connection.server.id);
  if (card.version !== NOTION_AUTHORITY_VERSION && (server === null || !isPlatformNotion(server))) {
    return false;
  }
  const login = await getMcpConnection(db, card.connection.id);
  return login?.status !== "connected" || !cardHolds(message, log.request, login);
}

/** The session's log as the operator reads it: a Notion access card that is unanswered and can no longer be granted reads as expired. */
export async function showExpiredNotionCards(db: Queryable, log: RequestLog): Promise<ConversationMessageRow[]> {
  const shown: ConversationMessageRow[] = [];
  for (const message of log.messages) {
    const card = isAnswered(message) ? null : accessCard(log.surface, message);
    const expired = card !== null && (await hasExpired(db, log, message, card));
    shown.push(expired ? { ...message, metadata: { ...message.metadata, notion_access: EXPIRED } } : message);
  }
  return shown;
}

const EXPIRED: NotionAccessMetadata = {
  version: NOTION_AUTHORITY_VERSION,
  status: "expired",
  decided_by_user_id: null,
  decided_at: null,
};
