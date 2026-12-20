import { useState } from "react";
import type { CollectionRecord, RecordsPage } from "../../api/types/tables";
import type { RecordStepping } from "./RecordDialog";

/** A step from the open record: to a record of the page shown, or to the edge of another page. */
export type RecordStep =
  { record: CollectionRecord } | { offset: number; landing: "first" | "last" };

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

type RecordSteppingOptions = {
  /** The saved record the dialog shows, if any. */
  open: CollectionRecord | null;
  onOpen: (record: CollectionRecord) => void;
  /** The read of the page shown, which keeps the page before while another loads. */
  page: {
    data: RecordsPage | undefined;
    isFetching: boolean;
    isSuccess: boolean;
    isPlaceholderData: boolean;
  };
  offset: number;
  total: number;
  pageSize: number;
  onOffsetChange: (offset: number) => void;
};

type RecordSteppingState = {
  stepping: RecordStepping | null;
  /** Gives up a move to another page that has not landed. */
  stopStepping: () => void;
};

type Landing = "first" | "last";

/**
 * The open record's stepping through its view. A step over the page's edge turns the page, and
 * the record at that page's near edge opens once it has loaded; a page that fails to load, or
 * loads empty, leaves the record open.
 */
export function useRecordStepping(options: RecordSteppingOptions): RecordSteppingState {
  const { open, onOpen, page, offset, total, pageSize, onOffsetChange } = options;
  // The edge of the page being loaded that the dialog moves to once it is there.
  const [landing, setLanding] = useState<Landing | null>(null);
  const records = page.data?.records ?? [];
  const loaded = page.isSuccess && !page.isPlaceholderData;

  if (landing && !page.isFetching) {
    setLanding(null);
    const landed = loaded ? records.at(landing === "first" ? 0 : -1) : undefined;
    if (landed) onOpen(landed);
  }

  const stopStepping = () => setLanding(null);
  // While the other page loads, the dialog shows the place it is moving to, and steps nowhere.
  if (landing) {
    const position = landing === "first" ? offset + 1 : offset + pageSize;
    return { stepping: { position, total }, stopStepping };
  }
  const steps = open && loaded ? recordSteps({ records, offset, total, pageSize }, open.id) : null;
  if (!steps) return { stepping: null, stopStepping };

  const take = (step: RecordStep | null) => {
    if (!step) return undefined;
    if ("record" in step) return () => onOpen(step.record);
    return () => {
      onOffsetChange(step.offset);
      setLanding(step.landing);
    };
  };
  const stepping: RecordStepping = {
    position: steps.position,
    total: steps.total,
    onPrevious: take(steps.previous),
    onNext: take(steps.next),
  };
  return { stepping, stopStepping };
}
