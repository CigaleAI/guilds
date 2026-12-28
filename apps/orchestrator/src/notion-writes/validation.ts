// The checks a Notion write passes before an operator is asked to review it, and again on the
// stored proposal before it is sent.

import { NotionWriteError } from "./errors.js";
import {
  NOTION_CONTENT_MAX_BYTES,
  NOTION_REASON_MAX_CHARS,
  NOTION_TITLE_MAX_CHARS,
  type NotionWrite,
  type NotionWriteArguments,
} from "./proposal.js";

const PAGE_ID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i;

// Characters a review cannot show: controls, invisible and direction-changing formatting, line
// separators, and lone surrogates. The joiners stay, as emoji and several scripts need them.
const UNSHOWABLE = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;

// Notion's markdown moves an existing page or database that content names with one of these tags.
const MOVING_TAG = /<\s*\/?\s*(?:page|database|data-source)\b/i;

/** Whether `text` is a Notion page id, with or without its dashes. */
export function isNotionPageId(text: string): boolean {
  return PAGE_ID.test(text);
}

function assertShowable(field: string, text: string): void {
  if (UNSHOWABLE.test(text)) {
    throw new NotionWriteError(422, `${field} holds control or invisible characters the operator could not review`);
  }
}

function checkLine(field: string, text: string, maxChars: number): string {
  const line = text.trim();
  if (!line) {
    throw new NotionWriteError(422, `${field} is required`);
  }
  if (line.length > maxChars) {
    throw new NotionWriteError(422, `${field} is longer than ${maxChars} characters`);
  }
  assertShowable(field, line);
  return line;
}

function checkContent(content: string): string {
  if (!content.trim()) {
    throw new NotionWriteError(422, "content is required");
  }
  if (Buffer.byteLength(content, "utf8") > NOTION_CONTENT_MAX_BYTES) {
    throw new NotionWriteError(422, `content is over ${NOTION_CONTENT_MAX_BYTES} bytes, too large to review; propose a shorter write`);
  }
  assertShowable("content", content.replace(/[\n\t]/g, ""));
  if (MOVING_TAG.test(content)) {
    throw new NotionWriteError(422, "content may not hold <page>, <database> or <data-source> tags; link to existing pages with markdown links");
  }
  return content;
}

/** The reason the operator reads beside a proposal. */
export function checkNotionReason(reason: string): string {
  return checkLine("reason", reason, NOTION_REASON_MAX_CHARS);
}

/** The one write `input` describes; NotionWriteError when it is not one an operator can review in full. */
export function checkNotionWrite(input: Pick<NotionWriteArguments, "operation" | "target_id" | "title" | "content">): NotionWrite {
  const target = input.target_id.trim();
  if (!isNotionPageId(target)) {
    throw new NotionWriteError(422, "target_id must be a Notion page id");
  }
  const content = checkContent(input.content);
  if (input.operation === "append") {
    if (input.title !== undefined) {
      throw new NotionWriteError(422, "append takes no title");
    }
    return { operation: "append", target_id: target, content };
  }
  const title = checkLine("title", input.title ?? "", NOTION_TITLE_MAX_CHARS);
  return { operation: "create_page", target_id: target, title, content };
}
