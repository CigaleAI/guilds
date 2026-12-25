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

/** The answer to a login the coach asked to read through. */
export function loginDecision(connection: NamedLogin, granted: boolean): RequestDecision {
  const verb = granted ? "Granted" : "Declined";
  return { accepted: granted, line: `${verb} read access to ${connectionLabel(connection)}.` };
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
