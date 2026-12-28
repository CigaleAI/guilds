// The Notion write proposals in a coach session's log. Every change of a proposal happens under its
// session's lock, which the caller holds, so each is decided once and settled once.

import type pg from "pg";
import {
  getConversationMessage,
  updateConversationMessage,
  type ConversationKind,
  type ConversationMessageRow,
} from "../db/conversations.js";
import type { Queryable } from "../db/pg.js";
import { matchingJson } from "../lib/decode.js";
import { NOTION_AUTHORITY_VERSION } from "../notion-access/binding.js";
import type { ConnectorLogin } from "../mcp/pool.js";
import { connectionSummary } from "../conversation/connection-reads.js";
import { NotionWriteError } from "./errors.js";
import {
  ACCESS_UNAVAILABLE,
  NOTION_WRITE_TOOLS,
  NOTION_WRITE_WIDGET,
  NotionWriteProposal,
  type BoundNotionWrite,
  type NotionWriteArguments,
  type NotionWriteOrigin,
  type NotionWriteSettlement,
  type NotionWriteState,
} from "./proposal.js";
import { notionWriteRefusal } from "./remote.js";
import { checkNotionReason, checkNotionWrite } from "./validation.js";

// Longer than a call and its reconnection can last, so a write still unsettled after it lost its answer.
const SENDING_MAX_MS = 10 * 60_000;

const ANSWER_LOST: NotionWriteSettlement = {
  state: "uncertain",
  outcome: {
    message: "The write was sent and its answer was lost. It may have happened: check Notion before proposing it again.",
    page_id: null,
    page_url: null,
    evidence: null,
  },
};

/** The proposal a coach session's log holds at a message seq. */
export type NotionWriteKey = { surface: ConversationKind; sessionId: string; seq: number };

/** A proposal with the message that keeps it. */
type StoredNotionWrite = { message: ConversationMessageRow; proposal: NotionWriteProposal };

/** An operator's decision: who took it, and when. */
export type NotionWriteDecision = { userId: string; at: Date };

/** The proposal of `input` through `login`, for the operator to decide; NotionWriteError when it cannot be sent as asked. */
export async function proposeNotionWrite(
  db: Queryable,
  origin: NotionWriteOrigin,
  login: ConnectorLogin,
  input: NotionWriteArguments,
): Promise<BoundNotionWrite> {
  const write = checkNotionWrite(input);
  const refusal = await notionWriteRefusal(db, login, write);
  if (refusal !== null) {
    throw new NotionWriteError(422, refusal);
  }
  return {
    widget: NOTION_WRITE_WIDGET,
    version: NOTION_AUTHORITY_VERSION,
    await_operator: true,
    ...origin,
    connection: connectionSummary(login),
    write,
    reason: checkNotionReason(input.reason),
    state: "pending",
    decided_by_user_id: null,
    decided_at: null,
    outcome: null,
  };
}

/** The proposal `message` keeps, or null when it keeps none of this session's at this seq. */
export function storedNotionWrite(surface: ConversationKind, message: ConversationMessageRow): StoredNotionWrite | null {
  if (message.payload.role !== "tool" || message.metadata.tool_name !== NOTION_WRITE_TOOLS[surface]) {
    return null;
  }
  const proposal = matchingJson(NotionWriteProposal, message.payload.content);
  const bound =
    proposal?.surface === surface && proposal.session_id === message.session_id && proposal.seq === message.seq;
  return proposal && bound ? { message, proposal } : null;
}

async function readNotionWrite(client: pg.PoolClient, key: NotionWriteKey): Promise<StoredNotionWrite> {
  const message = await getConversationMessage(client, key.surface, key.sessionId, key.seq);
  const stored = message && storedNotionWrite(key.surface, message);
  if (!stored) {
    throw new NotionWriteError(404, "notion write proposal not found");
  }
  return stored;
}

async function readPendingNotionWrite(client: pg.PoolClient, key: NotionWriteKey): Promise<StoredNotionWrite> {
  const stored = await readNotionWrite(client, key);
  if (stored.proposal.state !== "pending") {
    throw new NotionWriteError(409, `notion write is already ${stored.proposal.state}`);
  }
  return stored;
}

/** Keeps `change` on the proposal's own message, beside whatever else that message's result holds. */
async function keepNotionWrite(
  client: pg.PoolClient,
  surface: ConversationKind,
  stored: StoredNotionWrite,
  change: Partial<Pick<NotionWriteProposal, "state" | "decided_by_user_id" | "decided_at" | "outcome">>,
): Promise<NotionWriteProposal> {
  const { message } = stored;
  const proposal = { ...stored.proposal, ...change };
  await updateConversationMessage(client, surface, {
    session_id: message.session_id,
    seq: message.seq,
    payload: { ...message.payload, content: JSON.stringify(proposal) },
    metadata: message.metadata,
  });
  return proposal;
}

/** Claims the pending proposal at `key` for sending, so no other decision can send it too. */
export async function claimNotionWrite(
  client: pg.PoolClient,
  key: NotionWriteKey,
  decision: NotionWriteDecision,
): Promise<NotionWriteProposal> {
  const stored = await readPendingNotionWrite(client, key);
  checkNotionWrite(stored.proposal.write);
  return keepNotionWrite(client, key.surface, stored, {
    state: "approved_sending",
    decided_by_user_id: decision.userId,
    decided_at: decision.at.toISOString(),
  });
}

/** Declines the pending proposal at `key`; nothing is sent. */
export async function declineNotionWrite(
  client: pg.PoolClient,
  key: NotionWriteKey,
  decision: NotionWriteDecision,
): Promise<NotionWriteProposal> {
  return keepNotionWrite(client, key.surface, await readPendingNotionWrite(client, key), {
    state: "declined",
    decided_by_user_id: decision.userId,
    decided_at: decision.at.toISOString(),
  });
}

/** Settles the claimed proposal at `key`; one that was settled meanwhile stays as it is. */
export async function settleNotionWrite(
  client: pg.PoolClient,
  key: NotionWriteKey,
  settlement: NotionWriteSettlement,
): Promise<NotionWriteProposal> {
  const stored = await readNotionWrite(client, key);
  return stored.proposal.state === "approved_sending"
    ? keepNotionWrite(client, key.surface, stored, settlement)
    : stored.proposal;
}

/** The proposals of a session's log that are waiting on the operator or on Notion. */
export function openNotionWrites(surface: ConversationKind, messages: ConversationMessageRow[]): NotionWriteProposal[] {
  return messages
    .map((message) => storedNotionWrite(surface, message)?.proposal)
    .filter((proposal) => proposal?.state === "pending" || proposal?.state === "approved_sending")
    .filter((proposal) => proposal !== undefined);
}

/** An open proposal that ends without a decision: where it stood, and how it ends. */
export type NotionWriteLapse = { seq: number; from: NotionWriteState; settlement: NotionWriteSettlement };

/**
 * How the `open` proposals end without a decision at `now`: a pending one expires when its seq is
 * not among `writable`, and one that was sent is uncertain once its answer is overdue.
 */
export function lapsesOf(open: NotionWriteProposal[], writable: Set<number>, now: Date): NotionWriteLapse[] {
  const expired = open
    .filter((proposal) => proposal.state === "pending" && !writable.has(proposal.seq))
    .map((proposal) => ({ seq: proposal.seq, from: proposal.state, settlement: ACCESS_UNAVAILABLE }));
  const overdue = open
    .filter((proposal) => proposal.state === "approved_sending" && isOverdue(proposal, now))
    .map((proposal) => ({ seq: proposal.seq, from: proposal.state, settlement: ANSWER_LOST }));
  return [...expired, ...overdue];
}

function isOverdue(proposal: NotionWriteProposal, now: Date): boolean {
  return now.getTime() - Date.parse(proposal.decided_at ?? "") > SENDING_MAX_MS;
}

/** Closes the proposals `lapses` name; one that moved on since they were read stays as it is. */
export async function closeLapsedNotionWrites(
  client: pg.PoolClient,
  session: Omit<NotionWriteKey, "seq">,
  lapses: NotionWriteLapse[],
): Promise<void> {
  for (const { seq, from, settlement } of lapses) {
    const stored = await readNotionWrite(client, { ...session, seq });
    if (stored.proposal.state === from) {
      await keepNotionWrite(client, session.surface, stored, settlement);
    }
  }
}
