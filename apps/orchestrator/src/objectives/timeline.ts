// An objective's timeline: its activity entries and the chat messages linked to it, as one list.
import type { TimeBound } from "../db/objective-activity.js";
import type { ObjectiveKey } from "../db/objectives.js";
import type { ObjectivesDatabase } from "./index.js";
import { ObjectiveError } from "./errors.js";
import { decodeTimeCursor, encodeCursor } from "./validation.js";
import { timelineActivity, timelineMessage, type TimelineRowView, type TimelineView } from "./views.js";

/** The rows a timeline shows: all of them, the activity entries alone, or the messages alone. */
export type TimelineFilter = "all" | "changes" | "messages";

/** The page of a timeline to read: the cursor of the page before, the rows shown, and how many. */
export type TimelineRequest = { before?: string | undefined; show: TimelineFilter; limit: number };

/** A row of the timeline with what places it: its instant as its column holds it, its kind, and its id. */
type Placed = { at: string; kind: "message" | "activity"; id: string; row: TimelineRowView };

/** The cursor of a timeline page: the instant, the kind, and the id of its last row. */
type TimelineCursor = { at: string; kind: "message" | "activity"; id: string };

function cursorOf(before: string | undefined): TimelineCursor | null {
  if (before === undefined) {
    return null;
  }
  const [at, kind, id] = decodeTimeCursor("before", before, 3);
  if (at === undefined || id === undefined || (kind !== "message" && kind !== "activity")) {
    throw new ObjectiveError(422, "before is not a cursor this box returned");
  }
  return { at, kind, id };
}

/**
 * Where the rows of `kind` start after `cursor`. At one instant a message comes before an activity
 * entry, so after a message every entry of its instant is still to come, and after an entry no
 * message of its instant is.
 */
function boundFor(kind: Placed["kind"], cursor: TimelineCursor | null): TimeBound | null {
  if (cursor === null) {
    return null;
  }
  if (cursor.kind === kind) {
    return { at: cursor.at, id: cursor.id, sameInstant: false };
  }
  return { at: cursor.at, id: null, sameInstant: kind === "activity" };
}

/** The instant of a row in milliseconds, as rows of two lists are compared. */
function instant(at: string): number {
  return Date.parse(at.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00"));
}

/** Newest first; at one instant a message before an activity entry, then the higher id first. */
function newestFirst(a: Placed, b: Placed): number {
  const byTime = instant(b.at) - instant(a.at);
  if (byTime !== 0) {
    return byTime;
  }
  if (a.kind !== b.kind) {
    return a.kind === "message" ? -1 : 1;
  }
  return a.kind === "message" ? Number(b.id) - Number(a.id) : b.id.localeCompare(a.id);
}

/**
 * A page of the objective's timeline, newest first. The messages are read from the guild's chat,
 * so a cleared chat leaves the activity alone. The cursor holds the instant, the kind, and the id
 * of the page's last row, so rows of one instant keep one order across pages.
 */
export async function mergeTimeline(db: ObjectivesDatabase, key: ObjectiveKey, request: TimelineRequest): Promise<TimelineView> {
  const cursor = cursorOf(request.before);
  const limit = request.limit + 1;
  const [activity, messages] = await Promise.all([
    request.show === "messages" ? [] : db.listObjectiveActivity(key.id, { before: boundFor("activity", cursor), limit }),
    request.show === "changes" ? [] : db.listObjectiveMessages(key, { before: boundFor("message", cursor), limit }),
  ]);
  const placed: Placed[] = [
    ...activity.map((entry): Placed => ({ at: entry.created_at, kind: "activity", id: entry.id, row: timelineActivity(entry) })),
    ...messages.map((message): Placed => ({ at: message.created_at, kind: "message", id: String(message.id), row: timelineMessage(message) })),
  ].sort(newestFirst);
  const page = placed.slice(0, request.limit);
  const last = page.at(-1);
  return {
    rows: page.map((item) => item.row),
    next_before: placed.length > request.limit && last ? encodeCursor([last.at, last.kind, last.id]) : null,
  };
}
