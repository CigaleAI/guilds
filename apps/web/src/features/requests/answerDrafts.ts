import { useCallback, useSyncExternalStore } from "react";

/**
 * The answers an operator is writing, by request id. They live in the tab, apart from the chat
 * composer's draft: a draft stays while the operator moves between pages, and is lost on reload.
 */
const drafts = new Map<string, string>();
const listeners = new Set<() => void>();

/** The answer being written to a request; empty when none is. */
export function answerDraft(requestId: string): string {
  return drafts.get(requestId) ?? "";
}

/** Keeps the answer being written to a request; an empty text drops it. */
export function setAnswerDraft(requestId: string, text: string): void {
  if (text) drafts.set(requestId, text);
  else drafts.delete(requestId);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The answer being written to a request, and the way to change it. */
export function useAnswerDraft(requestId: string): [string, (text: string) => void] {
  const draft = useSyncExternalStore(
    subscribe,
    () => answerDraft(requestId),
    () => "",
  );
  const set = useCallback((text: string) => setAnswerDraft(requestId, text), [requestId]);
  return [draft, set];
}
