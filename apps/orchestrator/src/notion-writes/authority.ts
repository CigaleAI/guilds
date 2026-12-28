// What a proposed Notion write's authority rests on: the operator's request, the login's generation,
// and the read access card it was proposed under.

import type { McpConnectionRow } from "../db/mcp.js";
import { bindingHolds, bindNotionCard, NOTION_AUTHORITY_VERSION, type RequestLog } from "../notion-access/binding.js";
import { readGrantSeq } from "../notion-access/cards.js";
import type { BoundNotionWrite, NotionWriteOrigin, NotionWriteProposal } from "./proposal.js";

/** What a write proposed through `login` at `place` of the log rests on; null when the current request may not read the login. */
export function notionWriteOrigin(
  log: RequestLog,
  login: McpConnectionRow,
  place: Pick<BoundNotionWrite, "seq" | "generation">,
): NotionWriteOrigin | null {
  const grantSeq = readGrantSeq(log, login);
  return log.request === null || grantSeq === null
    ? null
    : { ...bindNotionCard(log.request, login, place.seq), generation: place.generation, grant_seq: grantSeq };
}

/** Whether what `proposal` rests on still holds: the current request, the login's generation, and the same grant. */
export function notionWriteHolds(proposal: NotionWriteProposal, log: RequestLog, login: McpConnectionRow): boolean {
  return (
    proposal.version === NOTION_AUTHORITY_VERSION &&
    bindingHolds(proposal, log.request, login) &&
    readGrantSeq(log, login) === proposal.grant_seq
  );
}
