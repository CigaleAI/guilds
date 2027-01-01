import type { FileContent, PromptInput } from "../../../api/types/notes";
import { draftAfterSave } from "../../../app/drafts";

/** The live memory as read from the server: its text and the version that text is. */
export type MemoryFile = Pick<FileContent, "content" | "version">;

/**
 * The operator's edit of the live memory. A clean draft follows the live memory; a dirty one is
 * pinned to the version it was started from, which its save expects, whatever is read since.
 */
export type MemoryDraft =
  | { kind: "clean" }
  | {
      kind: "dirty";
      text: string;
      /** The live memory the text was started from. */
      base: MemoryFile;
      /** A save was refused because the live memory is no longer `base`. */
      conflict: boolean;
    };

/** No edit: the editor shows the live memory as it is read. */
export const cleanMemoryDraft: MemoryDraft = { kind: "clean" };

/** The memory the draft is based on: its pinned version, or the live one when clean. */
export function memoryDraftBase(draft: MemoryDraft, live: MemoryFile): MemoryFile {
  return draft.kind === "dirty" ? draft.base : live;
}

/** The text in the editor: the draft's, or the live memory's when clean. */
export function memoryDraftText(draft: MemoryDraft, live: MemoryFile): string {
  return draft.kind === "dirty" ? draft.text : live.content;
}

/** Whether a version newer than the draft's base has been read since the draft started. */
export function memoryDraftIsBehind(draft: MemoryDraft, live: MemoryFile): boolean {
  return draft.kind === "dirty" && draft.base.version !== live.version;
}

/**
 * The draft after the operator types `text`. A clean draft pins the live memory as its base; text
 * equal to the base's is clean again.
 */
export function editMemoryDraft(draft: MemoryDraft, text: string, live: MemoryFile): MemoryDraft {
  const base = memoryDraftBase(draft, live);
  if (text === base.content) return cleanMemoryDraft;
  return { kind: "dirty", text, base, conflict: draft.kind === "dirty" && draft.conflict };
}

/** What saving the draft sends: its text, expecting the version it is based on. */
export function memoryDraftSaveInput(draft: MemoryDraft, live: MemoryFile): PromptInput {
  const { version } = memoryDraftBase(draft, live);
  return {
    content: memoryDraftText(draft, live),
    ...(version !== undefined ? { expected_version: version } : {}),
  };
}

/**
 * The draft once `saved` is written. Text typed while the save ran stays, based on what was saved.
 */
export function memoryDraftAfterSave(draft: MemoryDraft, saved: MemoryFile): MemoryDraft {
  if (draft.kind === "clean") return draft;
  const text = draftAfterSave(draft.text, saved.content);
  return text === null ? cleanMemoryDraft : { kind: "dirty", text, base: saved, conflict: false };
}

/** The draft once a save is refused because the live memory changed: the text is kept. */
export function conflictMemoryDraft(draft: MemoryDraft): MemoryDraft {
  return draft.kind === "dirty" ? { ...draft, conflict: true } : draft;
}

/** The draft based on the live memory instead, so its save replaces that version. */
export function repinMemoryDraft(draft: MemoryDraft, live: MemoryFile): MemoryDraft {
  return draft.kind === "dirty" ? { ...draft, base: live, conflict: false } : draft;
}
