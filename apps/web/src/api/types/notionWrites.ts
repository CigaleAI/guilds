/**
 * A Notion write a coach proposed, as its session's log keeps it (notion-writes/proposal.ts).
 * Timestamps are ISO-8601 in UTC.
 */

/** A login as a coach's tool result names it (conversation/connection-reads.ts). */
export type ConnectionSummary = {
  id: string;
  server: { id: string; slug: string; display_name: string };
  owner_scope: string;
  account_hint: string | null;
  status: string;
};

/** The one write a proposal makes: a child page under `target_id`, or content at its end. */
export type NotionWrite =
  | { operation: "create_page"; target_id: string; title: string; content: string }
  | { operation: "append"; target_id: string; content: string };

/** Where a proposal stands; `approved_sending` is allowed, with Notion's answer still to come. */
export type NotionWriteState =
  "pending" | "approved_sending" | "succeeded" | "failed" | "uncertain" | "declined" | "expired";

/** What came of a write: the server's own words, the page Notion named, and Notion's answer as untrusted evidence. */
export type NotionWriteOutcome = {
  message: string;
  page_id: string | null;
  page_url: string | null;
  evidence: string | null;
};

export type NotionWriteProposal = {
  widget: "notion_write_proposal";
  /** 2 is bound to the request and sign-in it was made for; the server closes a version 1 that is still pending. */
  version: 1 | 2;
  await_operator: true;
  surface: "studio" | "builder";
  session_id: string;
  seq: number;
  connection: ConnectionSummary;
  write: NotionWrite;
  reason: string;
  state: NotionWriteState;
  decided_at: string | null;
  outcome: NotionWriteOutcome | null;
};

/** The operator's answer to a proposed write: `POST …/notion-writes/:seq`. */
export type NotionWriteDecision = { seq: number; decision: "allow_once" | "decline" };
