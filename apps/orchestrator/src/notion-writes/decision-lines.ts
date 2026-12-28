// The operator's decisions on a coach's cards in the words the coach reads, and the one reply made of them.

import { Type, type Static } from "typebox";
import { ConnectionSummary } from "../conversation/connection-reads.js";
import type { NotionAccessMetadata } from "../db/schema/index.js";
import type { NotionWriteProposal, NotionWriteState } from "./proposal.js";

/** The operator's answer to one card: whether the coach got what it asked for, and the line that says so. */
export type CardDecision = { state: "decided"; accepted: boolean; line: string };

/** Where a card stands: undecided or still being sent, decided, or a draft the coach replaced in the same turn, which needs no answer. */
export type CardStanding = { state: "waiting" } | { state: "replaced" } | CardDecision;

export const WAITING: CardStanding = { state: "waiting" };

/** What an access card tells the operator of its login. */
export const NamedLogin = Type.Object({ connection: ConnectionSummary });
type NamedLogin = Static<typeof NamedLogin>;

const LOGIN_LINES: Record<NotionAccessMetadata["status"], (login: string) => string> = {
  granted: (login) => `Granted read access to ${login}.`,
  declined: (login) => `Declined read access to ${login}.`,
  withdrawn: (login) => `Took back read access to ${login}.`,
  expired: (login) => `The request to read ${login} expired.`,
};

/** The answer to a card that asks to read through a login. */
export function loginDecision({ connection }: NamedLogin, answer: NotionAccessMetadata["status"]): CardDecision {
  const name = connection.server.display_name;
  const login = connection.account_hint ? `${name} · ${connection.account_hint}` : name;
  return { state: "decided", accepted: answer === "granted", line: LOGIN_LINES[answer](login) };
}

/** Where a proposed write stands. Nothing Notion wrote goes in its line but the id of a page it created. */
export function notionWriteStanding({ write, state, outcome }: NotionWriteProposal): CardStanding {
  const creates = write.operation === "create_page";
  const what = creates ? `a page under ${write.target_id}` : `an append to ${write.target_id}`;
  const created = creates && outcome?.page_id ? ` The new page is ${outcome.page_id}.` : "";
  const standings: Record<NotionWriteState, CardStanding> = {
    pending: WAITING,
    approved_sending: WAITING,
    succeeded: { state: "decided", accepted: true, line: `Allowed the Notion write (${what}); it succeeded.${created}` },
    failed: { state: "decided", accepted: false, line: `Allowed the Notion write (${what}); it was not written.` },
    uncertain: {
      state: "decided",
      accepted: true,
      line: `Allowed the Notion write (${what}); its outcome is uncertain. It may have happened: re-read Notion before proposing it again.`,
    },
    declined: { state: "decided", accepted: false, line: `Declined the Notion write (${what}).` },
    expired: {
      state: "decided",
      accepted: false,
      line: `The Notion write (${what}) expired: access unavailable. Nothing was written.`,
    },
  };
  return standings[state];
}

/** The one reply that tells the coach every decision of its turn, or why there is none to send. */
export type DecisionReply = { reply: string } | { refusal: string };

/** The reply to a turn whose cards stand as `cards` say: refused while one waits, and when none was decided. */
export function replyToCards(cards: CardStanding[]): DecisionReply {
  if (cards.some(({ state }) => state === "waiting")) {
    return { refusal: "a card of the coach's last turn is still waiting" };
  }
  const decisions = cards.filter((card) => card.state === "decided");
  if (decisions.length === 0) {
    return { refusal: "the coach's last turn has no decision to continue from" };
  }
  const declined = decisions.length === 1 ? "Continue without it." : "Continue without what I declined.";
  const next = decisions.every(({ accepted }) => accepted) ? "Continue." : declined;
  return { reply: [...decisions.map(({ line }) => line), next].join(" ") };
}
