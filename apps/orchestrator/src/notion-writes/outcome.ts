// What a write's answer or failure means for its proposal. Remote text is never trusted to say so in
// words: only a page Notion names in its documented result counts as success.

import { Type } from "typebox";
import { wrapEvidence, escapeXml } from "../conversation/trust.js";
import { capBytes } from "../lib/bytes.js";
import { matchingJson } from "../lib/decode.js";
import { McpDisconnectedError, McpError, McpRpcError } from "../mcp/errors.js";
import { redact, type Redactions } from "../secrets/index.js";
import type { NotionWrite, NotionWriteSettlement } from "./proposal.js";
import { isNotionPageId } from "./validation.js";

const EVIDENCE_MAX_BYTES = 2 * 1024;
const NOTION_HOST = /(?:^|\.)notion\.(?:so|com|site)$/;

const CreatedPages = Type.Object({
  pages: Type.Array(Type.Object({ id: Type.String(), url: Type.Optional(Type.String()) }), { minItems: 1, maxItems: 1 }),
});
const UpdatedPage = Type.Object({ page_id: Type.String() });

/** A tool-level error as Notion writes it in a result's text. */
const ToolFailure = Type.Union([
  Type.Object({ object: Type.Literal("error") }),
  Type.Object({ error: Type.Union([Type.String(), Type.Object({})]) }),
  Type.Object({ name: Type.String({ pattern: "Error$" }) }),
  Type.Object({ code: Type.Literal("validation_error") }),
]);
const FAILURE_TEXT = /^\s*(?:mcp )?error\b/i;

type NotionPage = { id: string; url: string | null };

function notionUrl(url: string | undefined): string | null {
  const parsed = url === undefined ? null : URL.parse(url);
  return parsed?.protocol === "https:" && NOTION_HOST.test(parsed.hostname) ? parsed.href : null;
}

function samePage(left: string, right: string): boolean {
  return left.replaceAll("-", "").toLowerCase() === right.replaceAll("-", "").toLowerCase();
}

/** The page the answer to `write` names in its documented result, or null when it names none. */
function writtenPage(write: NotionWrite, answer: string): NotionPage | null {
  if (write.operation === "create_page") {
    const page = matchingJson(CreatedPages, answer)?.pages[0];
    return page && isNotionPageId(page.id) ? { id: page.id, url: notionUrl(page.url) } : null;
  }
  const updated = matchingJson(UpdatedPage, answer);
  return updated && samePage(updated.page_id, write.target_id) ? { id: updated.page_id, url: null } : null;
}

function remoteEvidence(text: string, redactions: Redactions): string {
  const [body] = capBytes(redact(text, redactions), EVIDENCE_MAX_BYTES);
  return wrapEvidence({ source: "notion_write", body: escapeXml(body) });
}

function unwritten(state: "failed" | "uncertain", evidence: string): NotionWriteSettlement {
  const message =
    state === "failed"
      ? "Notion refused the write."
      : "Notion did not confirm the write. It may have happened: check Notion before proposing it again.";
  return { state, outcome: { message, page_id: null, page_url: null, evidence } };
}

/** How `write` ends given the text its call answered; an answer that names no page and no error is uncertain. */
export function settlementOfAnswer(write: NotionWrite, answer: string, redactions: Redactions): NotionWriteSettlement {
  const evidence = remoteEvidence(answer, redactions);
  const page = writtenPage(write, answer);
  if (page !== null) {
    const message = write.operation === "create_page" ? "The page was created." : "The content was appended.";
    return { state: "succeeded", outcome: { message, page_id: page.id, page_url: page.url, evidence } };
  }
  const refused = FAILURE_TEXT.test(answer) || matchingJson(ToolFailure, answer) !== null;
  return unwritten(refused ? "failed" : "uncertain", evidence);
}

/** Whether the failure is Notion's refusal, or the login's before anything was sent, rather than a lost answer. */
function isRefusal(failure: Error): boolean {
  if (failure instanceof McpDisconnectedError || failure instanceof McpRpcError) {
    return true;
  }
  const status = failure instanceof McpError ? failure.status : null;
  return status !== null && status >= 400 && status < 500 && status !== 408;
}

/** How a write ends when its call threw: failed when it was refused, uncertain when its answer was lost. */
export function settlementOfFailure(failure: Error, redactions: Redactions): NotionWriteSettlement {
  return unwritten(isRefusal(failure) ? "failed" : "uncertain", remoteEvidence(failure.message, redactions));
}
