import type { CollectionRecord } from "../../api/types/tables";

/** A step from the open record: to a record of the page shown, or to the edge of another page. */
export type RecordStep =
  | { record: CollectionRecord }
  | { offset: number; landing: "first" | "last" };

export type RecordSteps = {
  /** The record's place among all the view's records, from 1, and how many they are. */
  position: number;
  total: number;
  previous: RecordStep | null;
  next: RecordStep | null;
};

export type RecordsView = {
  /** The records of the page shown, in its order. */
  records: readonly CollectionRecord[];
  /** How many records come before the page, and how many the view has over all its pages. */
  offset: number;
  total: number;
  pageSize: number;
};

/**
 * Where a record sits in a view and what lies either side of it. The record before a page's first
 * is the last of the page before, and the one after its last is the first of the page after.
 * Null for a record the page does not show.
 */
export function recordSteps(view: RecordsView, recordId: number): RecordSteps | null {
  const { records, offset, total, pageSize } = view;
  const index = records.findIndex((record) => record.id === recordId);
  if (index < 0) return null;
  const before = records[index - 1];
  const after = records[index + 1];
  const previous: RecordStep | null = before
    ? { record: before }
    : offset > 0
      ? { offset: Math.max(0, offset - pageSize), landing: "last" }
      : null;
  const next: RecordStep | null = after
    ? { record: after }
    : offset + records.length < total
      ? { offset: offset + pageSize, landing: "first" }
      : null;
  return { position: offset + index + 1, total, previous, next };
}
