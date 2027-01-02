/** What the caret is completing: a `@name` tag or a `#label` reference, and where it sits in the text. */
export type CompletionQuery = {
  kind: "mention" | "reference";
  /** The index of the `@` or `#`. */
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
export type Completions = { mentions: boolean; references: boolean };

/** What the caret is completing among what the composer completes, a tag before a reference. */
export function completionQueryAt(
  text: string,
  caret: number,
  completions: Completions,
): CompletionQuery | null {
  const mention = completions.mentions ? mentionQueryAt(text, caret) : null;
  if (mention || !completions.references) return mention;
  return referenceQueryAt(text, caret);
}

/** The labels a `#partial` offers: those that hold what is typed, whatever its case. */
export function matchesReference(label: string, typed: string): boolean {
  return label.toLowerCase().includes(typed.toLowerCase());
}
