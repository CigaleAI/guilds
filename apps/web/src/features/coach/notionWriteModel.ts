import type { NotionWriteProposal, NotionWriteState } from "../../api/types/notionWrites";
import { openStanding, type RequestStanding } from "./decisions";

/** What the operator is told before allowing a write, by the coach that proposed it. */
export const notionWriteWarning: Record<NotionWriteProposal["surface"], string> = {
  studio:
    "Allow once writes to Notion immediately, outside Guilds, even if you discard this Studio session.",
  builder:
    "Allow once writes to Notion immediately, outside Guilds, even if you discard this Builder session.",
};

/** What each operation does, as the card names it. */
export const notionOperationLabel: Record<NotionWriteProposal["write"]["operation"], string> = {
  create_page: "Create a page",
  append: "Append to a page",
};

/** What each operation's target is. */
export const notionTargetLabel: Record<NotionWriteProposal["write"]["operation"], string> = {
  create_page: "Parent page",
  append: "Page",
};

/** A proposed write in a few words: what it does, and the title of a new page. */
export function notionWriteLabel({ write }: NotionWriteProposal): string {
  return write.operation === "create_page"
    ? `Create a Notion page · ${write.title}`
    : "Append to a Notion page";
}

/** How a proposal's state reads on its card, and whether it is good news; null while it is pending. */
export type NotionWriteStatus = { label: string; good: boolean };

const statuses: Record<NotionWriteState, NotionWriteStatus | null> = {
  pending: null,
  approved_sending: { label: "Sending to Notion", good: true },
  succeeded: { label: "Written to Notion", good: true },
  failed: { label: "Failed", good: false },
  uncertain: { label: "Uncertain: check Notion", good: false },
  declined: { label: "Declined", good: false },
  expired: { label: "Expired: access unavailable", good: false },
};

export function notionWriteStatus(state: NotionWriteState): NotionWriteStatus | null {
  return statuses[state];
}

const standings: Record<NotionWriteState, RequestStanding> = {
  pending: openStanding,
  approved_sending: { state: "sending", outcome: null },
  succeeded: { state: "decided", outcome: { accepted: true } },
  failed: { state: "decided", outcome: { accepted: false } },
  uncertain: { state: "decided", outcome: { accepted: true } },
  declined: { state: "decided", outcome: { accepted: false } },
  expired: { state: "decided", outcome: { accepted: false } },
};

/** Where a proposed write stands among its turn's requests; one that may have happened is accepted. */
export function notionWriteStanding(state: NotionWriteState): RequestStanding {
  return standings[state];
}
