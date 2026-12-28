import type { ConversationMessageMetadata, LoginAnswer } from "../../api/types/studio";

/** Where a coach's requests stand, and the words their cards show. */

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

/** How a decided request ended. */
export type RequestOutcome = { accepted: boolean };

/**
 * Where a request stands. `open` waits on the operator; `sending` was allowed and waits on Notion;
 * `decided` carries its outcome; `replaced` was superseded in the same turn and needs no answer.
 */
export type RequestStanding = {
  state: "open" | "sending" | "decided" | "replaced";
  outcome: RequestOutcome | null;
};

export const openStanding: RequestStanding = { state: "open", outcome: null };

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

/** Where a request to read a login stands, by the answer kept on it. */
export function loginStanding(answer: LoginAnswer | null): RequestStanding {
  if (answer === null) return openStanding;
  return { state: "decided", outcome: { accepted: answer === "granted" } };
}

/** How long a grant from an access card lasts, by the card's version. */
export function readGrantTerm(version: number | undefined): string {
  return version === 2
    ? "This request only: your next message to the coach ends it."
    : "This session only.";
}

/** Whether the coach can continue: a request of its turn is decided, and none is open or sending. */
export function isTurnReady(requests: readonly Pick<RequestStanding, "state">[]): boolean {
  return (
    requests.some(({ state }) => state === "decided") &&
    requests.every(({ state }) => state === "decided" || state === "replaced")
  );
}
