import type { ConversationMessageMetadata, LoginAnswer } from "../../api/types/studio";

/** The operator's answers to a coach's requests, in the words the coach reads. */

/** A login as a request names it: its server and its account, each when known. */
export type NamedLogin = {
  server?: { slug?: string; display_name?: string };
  account_hint?: string | null;
};

/** The login an access request names, with its account when it has one. */
export function connectionLabel(connection: NamedLogin): string {
  const name = connection.server?.display_name || connection.server?.slug || "this login";
  return connection.account_hint ? `${name} · ${connection.account_hint}` : name;
}

/** The operator's answer to one request, in the words the coach reads. */
export type RequestDecision = { accepted: boolean; line: string };

/** The answer kept on a request to read a login; null while it waits. */
export function loginAnswer(metadata: ConversationMessageMetadata | null): LoginAnswer | null {
  return metadata?.notion_access?.status ?? metadata?.access_status ?? null;
}

/** Each answer as the request's card shows it. */
export const loginAnswerLabel: Record<LoginAnswer, string> = {
  granted: "Granted",
  declined: "Declined",
  withdrawn: "Taken back",
  expired: "Expired: ask the coach again",
};

const loginLines: Record<LoginAnswer, (login: string) => string> = {
  granted: (login) => `Granted read access to ${login}.`,
  declined: (login) => `Declined read access to ${login}.`,
  withdrawn: (login) => `Took back read access to ${login}.`,
  expired: (login) => `The request to read ${login} expired.`,
};

/** The answer to a login the coach asked to read through. */
export function loginDecision(connection: NamedLogin, answer: LoginAnswer): RequestDecision {
  return { accepted: answer === "granted", line: loginLines[answer](connectionLabel(connection)) };
}

/** How long a grant from an access card lasts, by the card's version. */
export function readGrantTerm(version: number | undefined): string {
  return version === 2
    ? "This request only: your next message to the coach ends it."
    : "This session only.";
}

/**
 * The one reply that answers every request a turn made, so the coach continues once with all of
 * them decided; null while any request is still open.
 */
export function batchReply(decisions: readonly (RequestDecision | null)[]): string | null {
  const all = decisions.filter((decision) => decision !== null);
  if (!all.length || all.length < decisions.length) return null;
  const next = all.some((decision) => !decision.accepted)
    ? all.length === 1
      ? "Continue without it."
      : "Continue without what I declined."
    : "Continue.";
  return [...all.map((decision) => decision.line), next].join(" ");
}
