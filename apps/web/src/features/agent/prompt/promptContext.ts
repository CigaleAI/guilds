import type { PromptFile } from "../../../api/types/notes";
import { draftAfterSave } from "../../../app/drafts";

/** What the operator is writing in the Prompt, and the version it started from. */
export type PromptDraft = { text: string; base: number | undefined };

/**
 * The Prompt editor against the saved Prompt: the saved text, the text shown, whether they differ, and
 * whether the edit started from a version older than the one saved since.
 */
type PromptEdit = { saved: string; value: string; dirty: boolean; conflict: boolean };

/** Where the operator's draft stands against the saved Prompt, which is undefined while it loads. */
export function promptEdit(draft: PromptDraft | null, prompt: PromptFile | undefined): PromptEdit {
  const saved = prompt?.content ?? "";
  const value = draft?.text ?? saved;
  const dirty = value !== saved;
  const conflict =
    dirty &&
    draft?.base !== undefined &&
    prompt?.version !== undefined &&
    draft.base !== prompt.version;
  return { saved, value, dirty, conflict };
}

/**
 * The Prompt's draft once `savedText` from it is stored as `saved`: none when the draft still holds
 * that text; otherwise the text typed while the save ran, started from the version just saved.
 */
export function promptDraftAfterSave(
  draft: PromptDraft | null,
  savedText: string,
  saved: PromptFile,
): PromptDraft | null {
  const text = draftAfterSave(draft?.text ?? null, savedText);
  return text === null ? null : { text, base: saved.version };
}
