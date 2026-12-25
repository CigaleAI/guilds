import type { NotionWriteProposal, NotionWriteState } from "../../api/types/notionWrites";
import type { RequestDecision } from "./decisions";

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

/** The new page's id for the coach; its log may hold a stub in the place of the proposal. */
function createdPage(proposal: NotionWriteProposal): string {
  const id = proposal.write.operation === "create_page" ? proposal.outcome?.page_id : null;
  return id ? ` The new page is ${id}.` : "";
}

/**
 * How a proposed write ended, in the words the coach reads; null until it ended. Nothing Notion
 * wrote goes in but the id of a page it created.
 */
export function notionWriteDecision(proposal: NotionWriteProposal): RequestDecision | null {
  const { operation, target_id: target } = proposal.write;
  const what = operation === "create_page" ? `a page under ${target}` : `an append to ${target}`;
  const ends: Record<NotionWriteState, RequestDecision | null> = {
    pending: null,
    approved_sending: null,
    succeeded: {
      accepted: true,
      line: `Allowed the Notion write (${what}); it succeeded.${createdPage(proposal)}`,
    },
    failed: {
      accepted: false,
      line: `Allowed the Notion write (${what}); it was not written.`,
    },
    uncertain: {
      accepted: true,
      line: `Allowed the Notion write (${what}); its outcome is uncertain. It may have happened: re-read Notion before proposing it again.`,
    },
    declined: { accepted: false, line: `Declined the Notion write (${what}).` },
    expired: {
      accepted: false,
      line: `The Notion write (${what}) expired: access unavailable. Nothing was written.`,
    },
  };
  return ends[proposal.state];
}
