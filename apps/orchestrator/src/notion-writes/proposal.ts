// A Notion write a coach proposes: what the coach may ask for, the proposal the session's log keeps,
// and where it stands until the operator's decision is settled.

import { Type, type Static } from "typebox";
import { ConnectionSummary } from "../conversation/connection-reads.js";
import type { ConversationKind } from "../db/conversations.js";

export const NOTION_WRITE_WIDGET = "notion_write_proposal";
export const NOTION_WRITE_VERSION = 1;

export const NOTION_TITLE_MAX_CHARS = 200;
export const NOTION_CONTENT_MAX_BYTES = 32 * 1024;
export const NOTION_REASON_MAX_CHARS = 500;

/** The tool each coach proposes a Notion write with; its results are the only proposals of that coach's sessions. */
export const NOTION_WRITE_TOOLS: Record<ConversationKind, string> = {
  studio: "studio_propose_notion_write",
  builder: "builder_propose_notion_write",
};

export const NOTION_WRITE_TOOL_DESCRIPTION =
  "Propose one write to Notion through a login this session can already read. create_page makes one child page under the page target_id; append adds markdown to the end of the page target_id. The operator reviews the whole proposal and allows it once or declines; the turn pauses until then. Nothing else can be written: no edit of existing text, deletion, move, property, database row, or permission change.";

/** What a coach asks to write, before it is checked. */
export const NotionWriteArguments = Type.Object({
  connection_id: Type.String({ description: "Granted Notion connection id. Required." }),
  operation: Type.Union([Type.Literal("create_page"), Type.Literal("append")], {
    description: "create_page: one new child page. append: markdown at the end of one existing page.",
  }),
  target_id: Type.String({
    description: "Notion page id (a UUID, not a URL): the parent page of create_page, or the page append adds to.",
  }),
  title: Type.Optional(
    Type.String({ description: `Title of the new page, at most ${NOTION_TITLE_MAX_CHARS} characters. create_page only, required there.` }),
  ),
  content: Type.String({
    description: `The complete markdown to write, at most ${NOTION_CONTENT_MAX_BYTES} bytes. Link to existing pages with markdown links.`,
  }),
  reason: Type.String({ description: `Why this write is needed, one sentence, at most ${NOTION_REASON_MAX_CHARS} characters. Required.` }),
});
export type NotionWriteArguments = Static<typeof NotionWriteArguments>;

/** One write, exactly as the operator reviews it and as it is sent. */
export const NotionWrite = Type.Union([
  Type.Object({
    operation: Type.Literal("create_page"),
    target_id: Type.String(),
    title: Type.String(),
    content: Type.String(),
  }),
  Type.Object({ operation: Type.Literal("append"), target_id: Type.String(), content: Type.String() }),
]);
export type NotionWrite = Static<typeof NotionWrite>;

/** `approved_sending` is allowed and not settled: the write may have reached Notion. */
const NotionWriteState = Type.Union([
  Type.Literal("pending"),
  Type.Literal("approved_sending"),
  Type.Literal("succeeded"),
  Type.Literal("failed"),
  Type.Literal("uncertain"),
  Type.Literal("declined"),
  Type.Literal("expired"),
]);
export type NotionWriteState = Static<typeof NotionWriteState>;

const Nullable = Type.Union([Type.String(), Type.Null()]);

/** What came of a write: the box's own words, the page Notion named, and Notion's redacted answer as evidence. */
const NotionWriteOutcome = Type.Object({
  message: Type.String(),
  page_id: Nullable,
  page_url: Nullable,
  evidence: Nullable,
});
export type NotionWriteOutcome = Static<typeof NotionWriteOutcome>;

/** A proposal as the session's log keeps it and the operator app reads it. */
export const NotionWriteProposal = Type.Object({
  widget: Type.Literal(NOTION_WRITE_WIDGET),
  version: Type.Literal(NOTION_WRITE_VERSION),
  await_operator: Type.Literal(true),
  surface: Type.Union([Type.Literal("studio"), Type.Literal("builder")]),
  session_id: Type.String(),
  seq: Type.Number(),
  generation: Type.Number(),
  requested_by_user_id: Type.String(),
  connection: ConnectionSummary,
  write: NotionWrite,
  reason: Type.String(),
  state: NotionWriteState,
  decided_by_user_id: Nullable,
  decided_at: Nullable,
  outcome: Type.Union([NotionWriteOutcome, Type.Null()]),
});
export type NotionWriteProposal = Static<typeof NotionWriteProposal>;

/** How a proposal ends once it is no longer waiting on the operator or on Notion. */
export type NotionWriteSettlement = {
  state: Extract<NotionWriteState, "succeeded" | "failed" | "uncertain" | "expired">;
  outcome: NotionWriteOutcome;
};

/** Where a proposal sits in a coach's log, and who proposed it for whom. */
export type NotionWriteOrigin = Pick<
  NotionWriteProposal,
  "surface" | "session_id" | "seq" | "generation" | "requested_by_user_id"
>;

/** How a proposal ends when its session, its login, or the operator's authority is gone: nothing is sent. */
export const ACCESS_UNAVAILABLE: NotionWriteSettlement = {
  state: "expired",
  outcome: { message: "Access unavailable. Nothing was written.", page_id: null, page_url: null, evidence: null },
};
