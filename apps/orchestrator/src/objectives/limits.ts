import { ObjectiveError } from "./errors.js";

/** The limits of an objective's parts, enforced when a part is written. Sizes are UTF-8 bytes of the text as written. */
export const OBJECTIVE_LIMITS = {
  titleBytes: 120,
  summaryBytes: 200,
  briefEntries: 20,
  briefEntryBytes: 2 * 1024,
  briefBytes: 8 * 1024,
  specBytes: 32 * 1024,
  specRevisions: 50,
  links: 20,
  linkLabelBytes: 80,
  linkUrlBytes: 300,
  reasonBytes: 200,
  waitingTextBytes: 200,
} as const;

/** The size of `text` as an objective's limits count it: its UTF-8 bytes. */
export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Whether a limit of `limit` bytes is written in KB: one of at least 1 KB. */
function inKilobytes(limit: number): boolean {
  return limit >= 1024;
}

/** `bytes` in the unit of a limit of `limit` bytes, without the unit: KB rounded up to one decimal, or bytes. */
function sizeNumber(bytes: number, limit: number): string {
  return inKilobytes(limit) ? String(Math.ceil((bytes / 1024) * 10) / 10) : String(bytes);
}

/** The unit a limit of `limit` bytes is written in. */
function sizeUnit(limit: number): string {
  return inKilobytes(limit) ? "KB" : "bytes";
}

/** The size of a part against its limit, as an accepted write answers with it: `spec: 30.1 of 32 KB`. */
export function sizeAgainstLimit(part: string, bytes: number, limit: number): string {
  return `${part}: ${sizeNumber(bytes, limit)} of ${sizeNumber(limit, limit)} ${sizeUnit(limit)}`;
}

/** The sizes a write to a part is checked with: what the part holds now, and what the write would make it. */
export type PartSizes = { now: number; would: number };

/**
 * Refuses a write that would take the `part` past `limit` bytes, with the limit, the size the part
 * has now, and the size the write would make it. `condense` names what to condense.
 */
export function assertWithinBytes(part: string, sizes: PartSizes, limit: number, condense = `the ${part}`): void {
  if (sizes.would <= limit) {
    return;
  }
  const unit = sizeUnit(limit);
  throw new ObjectiveError(
    422,
    `${part} would be ${sizeNumber(sizes.would, limit)} ${unit}; the limit is ${sizeNumber(limit, limit)} ${unit} ` +
      `and it is ${sizeNumber(sizes.now, limit)} ${unit} now. Condense ${condense} and write again.`,
  );
}

/** The count of a part against its limit, as an accepted write answers with it: `links: 3 of 20`. */
export function countAgainstLimit(part: string, count: number, limit: number): string {
  return `${part}: ${count} of ${limit}`;
}

/**
 * Refuses a write that would take the `part` past `limit` items, with the limit, the count the
 * part has now, and the count the write would make it. `condense` says how to make room.
 */
export function assertWithinCount(part: string, sizes: PartSizes, limit: number, condense: string): void {
  if (sizes.would <= limit) {
    return;
  }
  throw new ObjectiveError(
    422,
    `${part} would be ${sizes.would}; the limit is ${limit} and there are ${sizes.now} now. ${condense} and write again.`,
  );
}
