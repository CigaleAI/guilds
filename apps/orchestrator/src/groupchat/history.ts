import type { GroupMessageRow } from "../db/group-chat.js";

export const CONTEXT_HISTORY_LIMIT = 10;
export const HISTORY_CANDIDATE_LIMIT = 40;
export const REPLY_CONTEXT_RADIUS = 2;

/** A public message as a run's history reads it: its seq, who wrote it, its text, its tags, and what it replies to. */
export type HistoryMessage = Pick<
  GroupMessageRow,
  "seq" | "author_type" | "author_name" | "content" | "tagged_names"
> &
  Partial<Pick<GroupMessageRow, "reply_to_seq" | "request_id" | "answer_to_request_id" | "objective_id">>;

/**
 * A public message in a run's history: its seq, who sent it, its text, its tags, the seq it
 * replies to when it is a reply, the operator request it asks when it asks one, the request it
 * answers when it is an operator's answer to one, and the objective it is linked to when it is
 * linked to one.
 */
export type GroupHistoryItem = {
  seq: number;
  sentBy: string;
  content: string;
  tagged: string[];
  replyToSeq?: number;
  requestId?: string;
  answerToRequestId?: string;
  objectiveId?: string;
};

/** A history item with the seq its message sits at. */
export type GroupHistoryStateItem = GroupHistoryItem;

/** A row with a sequence number and optional reply pointer. */
export type SequencedReplyRow = Pick<GroupMessageRow, "seq"> & Partial<Pick<GroupMessageRow, "reply_to_seq">>;

/** The names a public message tags, as it stores them. */
export function storedTags(row: Pick<GroupMessageRow, "tagged_names">): string[] {
  return row.tagged_names;
}

export function historyItem(row: HistoryMessage): GroupHistoryItem {
  const item: GroupHistoryItem = {
    seq: Number(row.seq),
    sentBy: row.author_name || row.author_type,
    content: row.content,
    tagged: row.tagged_names,
  };
  if (row.reply_to_seq !== null && row.reply_to_seq !== undefined) {
    item.replyToSeq = Number(row.reply_to_seq);
  }
  if (row.request_id) {
    item.requestId = row.request_id;
  }
  if (row.answer_to_request_id) {
    item.answerToRequestId = row.answer_to_request_id;
  }
  if (row.objective_id) {
    item.objectiveId = row.objective_id;
  }
  return item;
}

export function recentGroupRows<R>(rows: readonly R[], limit = CONTEXT_HISTORY_LIMIT): R[] {
  if (limit < 1) {
    return [];
  }
  return rows.slice(-limit);
}

/**
 * The sequence numbers of the messages the addressed rows reply to, newest reply first; without
 * `addressedSeqs`, those of the latest row.
 */
export function replyTargetSeqs(rows: readonly SequencedReplyRow[], addressedSeqs?: readonly number[]): number[] {
  const addressed = new Set(addressedSeqs);
  const active =
    addressedSeqs === undefined ? rows.slice(-1) : rows.filter((row) => addressed.has(Number(row.seq)));
  const seen = new Set<number>();
  const targets: number[] = [];
  for (let index = active.length - 1; index >= 0; index -= 1) {
    const target = active[index]?.reply_to_seq;
    if (target !== null && target !== undefined && !seen.has(Number(target))) {
      const seq = Number(target);
      seen.add(seq);
      targets.push(seq);
    }
  }
  return targets;
}

/** The rows a group run's input carries in full: the messages it must consider, and the messages those reply to. */
export type RequiredInput<R> = { addressed: R[]; parents: R[] };

/**
 * The rows at `addressedSeqs`, and the rows they reply to that are not among them, each once in
 * sequence order. A reply target no longer in `rows` is left out.
 */
export function requiredInput<R extends SequencedReplyRow>(
  rows: readonly R[],
  addressedSeqs: readonly number[],
): RequiredInput<R> {
  const addressed = new Set(addressedSeqs);
  const targets = new Set(replyTargetSeqs(rows, addressedSeqs));
  return {
    addressed: rows.filter((row) => addressed.has(Number(row.seq))),
    parents: rows.filter((row) => targets.has(Number(row.seq)) && !addressed.has(Number(row.seq))),
  };
}

/**
 * The rows history may show: every row without `addressedSeqs`; with it, the rows whose text the
 * run's input does not already carry, which are the addressed rows, the rows they reply to, and
 * the latest row.
 */
function optionalRows<R extends SequencedReplyRow>(rows: readonly R[], addressedSeqs?: readonly number[]): R[] {
  if (addressedSeqs === undefined) {
    return [...rows];
  }
  const supplied = new Set([...addressedSeqs, ...replyTargetSeqs(rows, addressedSeqs)]);
  const latest = rows.at(-1);
  if (latest !== undefined) {
    supplied.add(Number(latest.seq));
  }
  return rows.filter((row) => !supplied.has(Number(row.seq)));
}

/** The message at `targetSeq` together with up to `radius` messages before and after it. */
export function surroundingRows<R extends Pick<GroupMessageRow, "seq">>(
  rows: readonly R[],
  targetSeq: number,
  radius = REPLY_CONTEXT_RADIUS,
): R[] {
  const at = rows.findIndex((row) => Number(row.seq) === Number(targetSeq));
  if (at < 0) {
    return [];
  }
  const start = Math.max(0, at - radius);
  const end = Math.min(rows.length, at + radius + 1);
  return rows.slice(start, end);
}

function replyContextSeqs(rows: readonly SequencedReplyRow[], addressedSeqs?: readonly number[]): Set<number> {
  const kept = new Set<number>();
  for (const targetSeq of replyTargetSeqs(rows, addressedSeqs)) {
    for (const row of surroundingRows(rows, targetSeq)) {
      kept.add(Number(row.seq));
    }
  }
  return kept;
}

/**
 * The candidate rows for history selection, of the rows history may show: the `±2` window around
 * each active reply target merged in sequence order with the last `HISTORY_CANDIDATE_LIMIT` rows.
 */
export function historyCandidateRows<R extends SequencedReplyRow>(
  rows: readonly R[],
  addressedSeqs?: readonly number[],
): R[] {
  const optional = optionalRows(rows, addressedSeqs);
  const kept = replyContextSeqs(rows, addressedSeqs);
  for (const row of recentGroupRows(optional, HISTORY_CANDIDATE_LIMIT)) {
    kept.add(Number(row.seq));
  }
  return optional.filter((row) => kept.has(Number(row.seq)));
}

/**
 * The history rows kept without Jev, of the rows history may show: the latest row, the `±2`
 * window around active reply targets, and the newest remaining rows up to `limit`, in sequence
 * order.
 */
export function defaultHistoryRows<R extends SequencedReplyRow>(
  rows: readonly R[],
  addressedSeqs?: readonly number[],
  limit = CONTEXT_HISTORY_LIMIT,
): R[] {
  const optional = optionalRows(rows, addressedSeqs);
  if (limit < 1 || !optional.length) {
    return [];
  }
  const shown = new Set(optional.map((row) => Number(row.seq)));
  const newest = [...shown].reverse();
  const priority = [newest[0], ...replyContextSeqs(rows, addressedSeqs), ...newest];
  const kept = new Set<number>();
  for (const seq of priority) {
    if (seq !== undefined && shown.has(seq) && kept.size < limit) {
      kept.add(seq);
    }
  }
  return optional.filter((row) => kept.has(Number(row.seq)));
}

export function historyStateItem(row: HistoryMessage): GroupHistoryStateItem {
  return historyItem(row);
}

export function groupChatHistory(
  rows: HistoryMessage[],
  options: { limit?: number | null } = {},
): GroupHistoryItem[] {
  const items = rows.map(historyItem);
  const limit = options.limit;
  if (limit === undefined || limit === null) {
    return items;
  }
  if (limit < 1) {
    return [];
  }
  return items.slice(-limit);
}
