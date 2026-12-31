import type { GuildAgentRow } from "../db/agents.js";
import type { GroupMessageRow } from "../db/group-chat.js";
import type { MessageRouting, RecipientRouting, TypeSafeUsage } from "../db/schema/index.js";

export type RecipientDecision = {
  source: "tags" | "typesafe" | "low_confidence" | "fallback";
  reason?: string;
  names: Set<string>;
  choice?: string;
  confidence?: number;
  probabilities?: Record<string, number>;
  model?: string;
  usage?: TypeSafeUsage;
};

export type HistoryDecision = {
  source: "limit" | "typesafe" | "fallback";
  reason?: string;
  rows: GroupMessageRow[];
  keep?: Record<string, number>;
  model?: string;
  usage?: TypeSafeUsage;
};

/** A public message as a router reads it: where it sits, who wrote it, its text, its tags, and what it replies to. */
export type RoutedMessage = Pick<
  GroupMessageRow,
  "seq" | "author_type" | "author_name" | "content" | "tagged_names"
> &
  Partial<Pick<GroupMessageRow, "reply_to_seq">>;

/** A guild member as a router offers it: its name, and the focus and Task that say its duties. */
export type RoutedMember = Pick<GuildAgentRow, "name" | "focus" | "task">;

/** What a group chat asks of its router: who a message wakes, and which history an agent reads. */
export type GroupRouter = {
  forOrg?(orgId: string): Promise<GroupRouter>;
  configured: boolean;
  recipients(args: {
    rows: RoutedMessage[];
    members: RoutedMember[];
    pending: Array<Pick<RoutedMember, "name">>;
    taggedNames?: Set<string>;
    ruleNames?: Set<string>;
  }): Promise<RecipientDecision>;
  history(args: {
    rows: GroupMessageRow[];
    agentName: string;
    agentFocus?: string;
    addressedSeqs?: readonly number[];
  }): Promise<HistoryDecision>;
};

export function serializeRecipientDecision(decision: RecipientDecision): RecipientRouting {
  const payload: RecipientRouting = {
    source: decision.source,
    names: [...decision.names].sort(),
  };
  if (decision.reason) {
    payload.reason = decision.reason;
  }
  if (decision.choice) {
    payload.choice = decision.choice;
  }
  if (decision.confidence !== undefined) {
    payload.confidence = decision.confidence;
  }
  if (decision.probabilities) {
    payload.probabilities = decision.probabilities;
  }
  if (decision.model) {
    payload.model = decision.model;
  }
  if (decision.usage) {
    payload.usage = decision.usage;
  }
  return payload;
}

/** One public message's routing: where it sits, the members it selected, and the decision that chose them. */
export type MessageDecision = {
  seq: number;
  /** Whether the message names its recipients itself, by tag or by replying to an agent. */
  direct: boolean;
  recipientIds: Set<string>;
  decision: RecipientDecision;
};

export function serializeMessageDecision(routed: MessageDecision): MessageRouting {
  return {
    seq: routed.seq,
    recipient_ids: [...routed.recipientIds].sort(),
    ...serializeRecipientDecision(routed.decision),
  };
}
