import { OBJECTIVE_STATES, type ObjectiveLink } from "../db/schema/index.js";
import { ObjectiveError } from "./errors.js";
import { OBJECTIVE_LIMITS, assertWithinBytes, byteLength } from "./limits.js";

/** A state of an objective. */
export type ObjectiveState = (typeof OBJECTIVE_STATES)[number];

/** The states in which work on an objective goes on. */
export const ACTIVE_OBJECTIVE_STATES = ["open", "blocked", "in_review"] as const satisfies readonly ObjectiveState[];

/** The states in which an objective is over. */
export const CLOSED_OBJECTIVE_STATES = ["done", "cancelled"] as const satisfies readonly ObjectiveState[];

/** Whether an objective in `state` is active. */
export function isActiveState(state: ObjectiveState): boolean {
  return ACTIVE_OBJECTIVE_STATES.some((active) => active === state);
}

/** `text` as an objective stores it; a NUL character, which the database holds in no text, is refused. */
export function validateText(part: string, text: string): string {
  if (text.includes("\u0000")) {
    throw new ObjectiveError(422, `${part} holds a NUL character`);
  }
  return text;
}

/**
 * One line of an objective, trimmed: required, without a line break, and within `limit` bytes.
 * `current` is the line the part holds now, which a refusal for size reports.
 */
export function validateLine(part: string, limit: number, value: string, current = ""): string {
  const line = validateText(part, value).trim();
  if (!line) {
    throw new ObjectiveError(422, `${part} is required`);
  }
  if (/[\r\n]/.test(line)) {
    throw new ObjectiveError(422, `${part} is one line`);
  }
  assertWithinBytes(part, { now: byteLength(current), would: byteLength(line) }, limit);
  return line;
}

/**
 * The reason of a write, one line in the writer's words. A `required` one that is missing or blank
 * is refused; one left out where it is not required is empty.
 */
export function validateReason(value: string | undefined, required: boolean): string {
  if (value === undefined || !value.trim()) {
    if (required) {
      throw new ObjectiveError(422, "reason is required: one line, in your own words, on why this write is made");
    }
    return "";
  }
  return validateLine("reason", OBJECTIVE_LIMITS.reasonBytes, value);
}

/** A link as an objective stores it: a one-line label and an `http` or `https` URL, each within its limit. */
export function validateLink(link: ObjectiveLink): ObjectiveLink {
  const label = validateLine("link label", OBJECTIVE_LIMITS.linkLabelBytes, link.label);
  const url = validateLine("link URL", OBJECTIVE_LIMITS.linkUrlBytes, link.url);
  if (!URL.canParse(url) || !["http:", "https:"].includes(new URL(url).protocol)) {
    throw new ObjectiveError(422, `link URL must be an http or https URL: ${url}`);
  }
  return { label, url };
}

/** The words a list of objectives is filtered by: a state, or every active or closed one. */
const STATE_FILTERS = ["all", "active", "closed", ...OBJECTIVE_STATES] as const;

/** The states a list filtered by `filter` keeps; none named for `all` or no filter. An unknown word is refused. */
export function filterStates(filter: string | undefined): readonly ObjectiveState[] | undefined {
  if (filter === undefined || filter === "all") {
    return undefined;
  }
  if (filter === "active") {
    return ACTIVE_OBJECTIVE_STATES;
  }
  if (filter === "closed") {
    return CLOSED_OBJECTIVE_STATES;
  }
  const state = OBJECTIVE_STATES.find((candidate) => candidate === filter);
  if (state === undefined) {
    throw new ObjectiveError(422, `state must be one of ${STATE_FILTERS.join(", ")}`);
  }
  return [state];
}

/** A state a write names, checked; an unknown word is refused. */
export function validateState(value: string): ObjectiveState {
  const state = OBJECTIVE_STATES.find((candidate) => candidate === value);
  if (state === undefined) {
    throw new ObjectiveError(422, `state must be one of ${OBJECTIVE_STATES.join(", ")}`);
  }
  return state;
}

/** A page cursor as a client holds it: the parts that place the page's last row, joined and encoded. */
export function encodeCursor(parts: readonly string[]): string {
  return Buffer.from(JSON.stringify(parts), "utf8").toString("base64url");
}

/** The `count` parts of a page cursor a client sent back; one this box did not write is refused, naming `parameter`. */
export function decodeCursor(parameter: string, value: string, count: number): string[] {
  const refusal = new ObjectiveError(422, `${parameter} is not a cursor this box returned`);
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw refusal;
  }
  if (Array.isArray(parts) && parts.length === count && parts.every((part): part is string => typeof part === "string")) {
    return parts;
  }
  throw refusal;
}

const COLUMN_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}(:?\d{2})?)$/;

/**
 * The parts of a cursor that places a row by its time: `count` parts, the first an instant as a
 * column holds it. One this box did not write is refused, naming `parameter`.
 */
export function decodeTimeCursor(parameter: string, value: string, count: number): string[] {
  const parts = decodeCursor(parameter, value, count);
  if (!COLUMN_TIMESTAMP.test(parts[0] ?? "")) {
    throw new ObjectiveError(422, `${parameter} is not a cursor this box returned`);
  }
  return parts;
}
