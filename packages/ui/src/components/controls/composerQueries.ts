/** What the caret is completing: a tag, objective or file, and where it sits in the text. */
export type CompletionQuery = {
  kind: "mention" | "reference" | "file";
  /** The index of the opening sign. */
  start: number;
  /** The caret. */
  end: number;
  /** What is typed after the sign. */
  text: string;
};

/** The `@partial` right before the caret, if the caret is completing a tag. */
export function mentionQueryAt(text: string, caret: number): CompletionQuery | null {
  const match = /(?:^|[^A-Za-z0-9-])@([a-z0-9-]{0,62})$/.exec(text.slice(0, caret));
  if (!match) return null;
  const typed = match[1] ?? "";
  return { kind: "mention", start: caret - typed.length - 1, end: caret, text: typed };
}

/**
 * The `#partial` right before the caret, if the caret is completing a reference. The sign opens
 * the text or follows white space, and what follows it starts with no space and stays on its
 * line: a label holds spaces, and a Markdown heading is no reference.
 */
export function referenceQueryAt(text: string, caret: number): CompletionQuery | null {
  const match = /(?:^|\s)#((?:[^\s#][^\n#]{0,79})?)$/.exec(text.slice(0, caret));
  if (!match) return null;
  const typed = match[1] ?? "";
  return { kind: "reference", start: caret - typed.length - 1, end: caret, text: typed };
}

/** What a composer completes: tags, references, both, or neither. */
export type Completions = { mentions: boolean; references: boolean; files?: boolean };

/** What the caret is completing among what the composer completes, a tag before a reference. */
export function completionQueryAt(
  text: string,
  caret: number,
  completions: Completions,
): CompletionQuery | null {
  const mention = completions.mentions ? mentionQueryAt(text, caret) : null;
  if (mention) return mention;
  const reference = completions.references ? referenceQueryAt(text, caret) : null;
  if (!completions.files) return reference;
  const match = /(?:^|\s)\+((?:[^\s+][^\n+]{0,254})?)$/.exec(text.slice(0, caret));
  if (!match) return reference;
  const typed = match[1] ?? "";
  const start = caret - typed.length - 1;
  return reference && reference.start > start
    ? reference
    : { kind: "file", start, end: caret, text: typed };
}

/** The labels a `#partial` offers: those that hold what is typed, whatever its case. */
export function matchesReference(label: string, typed: string): boolean {
  return label.toLowerCase().includes(typed.toLowerCase());
}

/** Lower is better. Prefer literal matches, then ordered letters close together. */
function matchCost(value: string, query: string): number {
  const text = value.toLowerCase();
  const at = text.indexOf(query);
  if (at >= 0) return at === 0 ? 0 : 1 + at / text.length;
  let end = -1;
  for (const letter of query) {
    end = text.indexOf(letter, end + 1);
    if (end < 0) return Infinity;
  }
  return 3 + (end - query.length + 1) / text.length;
}

/** Preserve the caller's recency ordering for an empty query and equal matches. */
export function matchingFiles<T extends { name: string; description: string }>(
  files: readonly T[],
  typed: string,
): T[] {
  const query = typed.trim().toLowerCase();
  if (!query) return files.slice(0, 6);
  return files
    .map((file) => ({
      file,
      cost: Math.min(matchCost(file.name, query), 2 + matchCost(file.description, query)),
    }))
    .filter((hit) => Number.isFinite(hit.cost))
    .sort((a, b) => a.cost - b.cost)
    .slice(0, 6)
    .map((hit) => hit.file);
}
