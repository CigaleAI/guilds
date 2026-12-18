import { formatCost } from "../../../app/format";

/** What a Video message says of a job: whether its video is ready and where, or why it failed, and what it cost. */
export type VideoNote = {
  status: "ready" | "failed";
  home_path?: string;
  error?: string;
  cost_usd: number | null;
};

const VIDEO_PREFIX = "Video: ";

function isVideoNote(value: unknown): value is VideoNote {
  if (typeof value !== "object" || value === null) return false;
  const status: unknown = Reflect.get(value, "status");
  const cost: unknown = Reflect.get(value, "cost_usd");
  return (status === "ready" || status === "failed") && (cost === null || typeof cost === "number");
}

/** The job a Video message's text tells of; null when the text is not one. */
export function parseVideoNote(text: string): VideoNote | null {
  if (!text.startsWith(VIDEO_PREFIX)) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(VIDEO_PREFIX.length));
    return isVideoNote(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The transcript row of a delivered video: where it is and what it cost, or why it failed; generic when its message cannot be read. */
export function videoNoteTitle(note: VideoNote | null): string {
  if (note === null) return "Woken by its video";
  if (note.status === "failed") return `Woken by its video · failed: ${note.error ?? "no reason given"}`;
  const cost = note.cost_usd === null ? "" : ` · ${formatCost(note.cost_usd)}`;
  return `Woken by its video · ${note.home_path ?? "ready"}${cost}`;
}
