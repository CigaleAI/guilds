// What a write's answer or failure means for its proposal. Remote text is never trusted to say so in
// words: only a page Notion names in its documented result counts as success.

import { Type } from "typebox";
import { wrapEvidence, escapeXml } from "../conversation/trust.js";
import { capBytes } from "../lib/bytes.js";
import { matchingJson } from "../lib/decode.js";
import { McpCallNotSentError, McpDisconnectedError, McpError, McpRpcError } from "../mcp/errors.js";
import type { ToolAnswer } from "../mcp/session.js";
import { redact, type Redactions } from "../secrets/index.js";
import type { NotionWrite, NotionWriteSettlement } from "./proposal.js";
import { isNotionPageId } from "./validation.js";

const EVIDENCE_MAX_BYTES = 2 * 1024;

/** A web address in remote text, whose slashes JSON may escape: its scheme, user, host and path, query and fragment. */
const WEB_ADDRESS = /(https?:(?:\\?\/){2})(?:[^\s"<>/?#]*@)?([^\s"<>?#]*)(?:[?#][^\s"<>]*)?/gi;

const CreatedPages = Type.Object({
  pages: Type.Array(Type.Object({ id: Type.String() }), { minItems: 1, maxItems: 1 }),
});
const UpdatedPage = Type.Object({ page_id: Type.String() });

/** The codes of Notion's API errors that say it rejected the request, so it wrote nothing. */
const NotionRefusal = Type.Object({
  code: Type.Union([
    Type.Literal("invalid_json"),
    Type.Literal("invalid_request_url"),
    Type.Literal("invalid_request"),
    Type.Literal("validation_error"),
    Type.Literal("missing_version"),
    Type.Literal("unauthorized"),
    Type.Literal("restricted_resource"),
    Type.Literal("object_not_found"),
  ]),
});

/** The JSON-RPC errors that reject a request before it runs: invalid request, unknown method, invalid params. */
const REJECTED_REQUEST_CODES: ReadonlySet<number | null> = new Set([-32600, -32601, -32602]);

/** The 4xx statuses that do not say the request was refused: a timeout, and too many requests. */
const UNSETTLED_STATUSES: ReadonlySet<number> = new Set([408, 429]);

type NotionPage = { id: string; url: string | null };

/** The address of the page `pageId`, a checked Notion page id, names. */
function notionPageUrl(pageId: string): string {
  return `https://www.notion.so/${pageId.replaceAll("-", "").toLowerCase()}`;
}

function samePage(left: string, right: string): boolean {
  return left.replaceAll("-", "").toLowerCase() === right.replaceAll("-", "").toLowerCase();
}

/**
 * The page the answer to `write` names in its documented result, or null when it names none. A created
 * page is linked by its id; an appended one has no link, as the write already names it.
 */
function writtenPage(write: NotionWrite, answer: string): NotionPage | null {
  if (write.operation === "create_page") {
    const page = matchingJson(CreatedPages, answer)?.pages[0];
    return page && isNotionPageId(page.id) ? { id: page.id, url: notionPageUrl(page.id) } : null;
  }
  const updated = matchingJson(UpdatedPage, answer);
  return updated && samePage(updated.page_id, write.target_id) ? { id: write.target_id, url: null } : null;
}

/** Remote text as evidence. Its addresses lose their user, query and fragment, which may hold a secret the box does not know. */
function remoteEvidence(text: string, redactions: Redactions): string {
  const [body] = capBytes(redact(text, redactions).replace(WEB_ADDRESS, "$1$2"), EVIDENCE_MAX_BYTES);
  return wrapEvidence({ source: "notion_write", body: escapeXml(body) });
}

const UNWRITTEN_MESSAGES = {
  not_sent: "The write was not sent to Notion.",
  refused: "Notion refused the write.",
  unconfirmed: "Notion did not confirm the write. It may have happened: check Notion before proposing it again.",
};

/** How a write that did not succeed ends: uncertain when it is unconfirmed, failed otherwise. */
function unwritten(reason: keyof typeof UNWRITTEN_MESSAGES, evidence: string): NotionWriteSettlement {
  return {
    state: reason === "unconfirmed" ? "uncertain" : "failed",
    outcome: { message: UNWRITTEN_MESSAGES[reason], page_id: null, page_url: null, evidence },
  };
}

/**
 * How `write` ends given what its call answered. An answer marked as an error never succeeds, and
 * one that names neither the page nor a refusal is uncertain.
 */
export function settlementOfAnswer(write: NotionWrite, answer: ToolAnswer, redactions: Redactions): NotionWriteSettlement {
  const evidence = remoteEvidence(answer.text, redactions);
  const page = answer.isError ? null : writtenPage(write, answer.text);
  if (page !== null) {
    const message = write.operation === "create_page" ? "The page was created." : "The content was appended.";
    return { state: "succeeded", outcome: { message, page_id: page.id, page_url: page.url, evidence } };
  }
  return unwritten(matchingJson(NotionRefusal, answer.text) === null ? "unconfirmed" : "refused", evidence);
}

/** Whether the failure says that nothing was written: the login's refusal before the call, or the server's of the request. */
function isRefusal(failure: Error): boolean {
  if (failure instanceof McpDisconnectedError) {
    return true;
  }
  if (failure instanceof McpRpcError) {
    return REJECTED_REQUEST_CODES.has(failure.code);
  }
  const status = failure instanceof McpError ? failure.status : null;
  return status !== null && status >= 400 && status < 500 && !UNSETTLED_STATUSES.has(status);
}

/** What a failed call said: its message, with the server's own words when it answered a JSON-RPC error. */
function failureText(failure: Error): string {
  return failure instanceof McpRpcError ? `${failure.message}: ${failure.remoteMessage}` : failure.message;
}

/** How a write ends when its call threw: failed when it was not sent or was refused, uncertain when it may have been written. */
export function settlementOfFailure(failure: Error, redactions: Redactions): NotionWriteSettlement {
  if (failure instanceof McpCallNotSentError) {
    return unwritten("not_sent", remoteEvidence(failureText(failure.cause), redactions));
  }
  return unwritten(isRefusal(failure) ? "refused" : "unconfirmed", remoteEvidence(failureText(failure), redactions));
}
