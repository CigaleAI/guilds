import { draftAfterSave } from "./drafts";

/** A text an operator edits whose saves are versioned, such as a Prompt: its saved text and its live version. */
export type VersionedText = { content: string; version?: number };

/** A version of a versioned text that was replaced: its text, when it was replaced, and by whom when known. */
export type TextRevision = {
  version: number;
  content: string;
  replaced_at: string;
  replaced_by_name: string | null;
};

/** What the operator is writing in a versioned text, and the version it started from. */
export type TextDraft = { text: string; base: number | undefined };

/**
 * The editor against the saved text: the saved text, the text shown, whether they differ, and
 * whether the edit started from a version older than the one saved since.
 */
type TextEdit = { saved: string; value: string; dirty: boolean; conflict: boolean };

/** Where the operator's draft stands against the saved text, which is undefined while it loads. */
export function textEdit(draft: TextDraft | null, text: VersionedText | undefined): TextEdit {
  const saved = text?.content ?? "";
  const value = draft?.text ?? saved;
  const dirty = value !== saved;
  const conflict =
    dirty && draft?.base !== undefined && text?.version !== undefined && draft.base !== text.version;
  return { saved, value, dirty, conflict };
}

/**
 * The draft once `savedText` from it is stored as `saved`: none when the draft still holds that
 * text; otherwise the text typed while the save ran, started from the version just saved.
 */
export function textDraftAfterSave(
  draft: TextDraft | null,
  savedText: string,
  saved: VersionedText,
): TextDraft | null {
  const text = draftAfterSave(draft?.text ?? null, savedText);
  return text === null ? null : { text, base: saved.version };
}
