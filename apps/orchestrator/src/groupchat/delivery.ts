import type { PendingGroupAgentRow } from "../db/group-chat.js";
import type { RunRecipientRouting } from "../db/schema/index.js";

export class DeliveryCreateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeliveryCreateError";
  }
}

/**
 * The release that may let a refused delivery start: an admission slot's, after the one numbered
 * `seen`, when the plan or the box is full; otherwise an instance's.
 */
export type AwaitedRelease = { release: "slot"; seen: number } | { release: "instance" };

/** The delivery may not start until the release it awaits. */
export class DeliveryBusyError extends Error {
  constructor(readonly awaited: AwaitedRelease) {
    super("busy");
    this.name = "DeliveryBusyError";
  }
}

/** The delivery's agent is disabled by an open blocking issue: the delivery is put off until the issue is resolved. */
export class DeliveryDisabledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeliveryDisabledError";
  }
}

/** A message a group run must consider: where it sits, and whether it names the agent itself, by tag or by replying to it. */
export type AddressedMessage = { seq: number; direct: boolean };

/** One group run to start: the agent, the snapshot it sees, the messages it must consider, and why each selected it. */
export type GroupDelivery = {
  agentId: string;
  throughSeq: number;
  /** The messages the run must consider, in sequence order. */
  addressed: AddressedMessage[];
  recipients: RunRecipientRouting | null;
  /** The id the delivery's run is created under, chosen by the dispatcher so an interrupt can name it. */
  runId?: string;
  /** Whether an interrupt reached the delivery: before admission it is dropped, after it its run is cancelled. */
  interrupted?: () => boolean;
};

export type GroupRunner = {
  /** Whether a group run of the agent would find an instance available now. */
  canTakeGroupDelivery(agentId: string): Promise<boolean>;
  /** Resolves once an instance, or a hold on it, is released after the release numbered `seen`. */
  waitForLockRelease(seen: number): Promise<void>;
  /** Resolves once an admission slot is released after the release numbered `seen`. */
  waitForSlotRelease(seen: number): Promise<void>;
  deliverGroupRun(delivery: GroupDelivery): Promise<void>;
  /** Stops the run, if it is still generating; a run not yet created or already ended is left alone. */
  cancelRun(runId: string): Promise<void>;
  lockGeneration: number;
};

/** A group run under way: its agent and the snapshot it was given. */
export type ActiveDelivery = {
  id: string;
  name: string;
  throughSeq: number;
  /** The id of the delivery's run, from preparation to completion. */
  runId: string;
  /** Set by an interrupt; the run checks it once it is admitted. */
  interrupted: boolean;
  task?: Promise<void>;
};

/** A pending agent as the dispatcher reads it: who it is, and how far it has seen the chat. */
export type PendingAgent = Pick<PendingGroupAgentRow, "id" | "name" | "group_chat_delivered_through">;

/**
 * Pending agents as the dispatcher sees them: an agent in a group run has seen the chat through
 * that run's snapshot, so it is pending only for what came after.
 */
export function withActiveCursors<T extends PendingAgent>(
  pending: T[],
  active: ReadonlyMap<string, ActiveDelivery>,
  snapshot: number,
): T[] {
  return pending
    .map((agent) => {
      const delivery = active.get(agent.id);
      if (delivery === undefined) {
        return agent;
      }
      return { ...agent, group_chat_delivered_through: Math.max(agent.group_chat_delivered_through, delivery.throughSeq) };
    })
    .filter((agent) => agent.group_chat_delivered_through < snapshot);
}

/** The picked agents that start a run now, and whether one of them waits for an instance to come free. */
export type DeliveryStart<T> = { start: T[]; waitsForRelease: boolean };

/**
 * Which picked agents start a run now, of those `available` to take one. A tagged agent starts as
 * soon as it is available, alongside other group runs. An agent picked without a tag runs alone:
 * it starts only when no other group run is under way or starting.
 */
export function deliveriesToStart<T extends Pick<PendingAgent, "id" | "name">>(args: {
  actionable: T[];
  tagged: ReadonlySet<string>;
  active: ReadonlyMap<string, ActiveDelivery>;
  available: ReadonlySet<string>;
}): DeliveryStart<T> {
  const waiting = args.actionable.filter((agent) => !args.active.has(agent.id));
  const idle = waiting.filter((agent) => args.available.has(agent.id));
  const start = idle.filter((agent) => args.tagged.has(agent.name));
  const untagged = idle.find((agent) => !args.tagged.has(agent.name));
  if (untagged && args.active.size + start.length === 0) {
    start.push(untagged);
  }
  return { start, waitsForRelease: idle.length < waiting.length };
}

/** The group runs an interrupting post stops: the tagged agents' runs, or every run when untagged. */
export function interruptTargets(activeAgentIds: string[], taggedAgentIds: string[]): string[] {
  if (!taggedAgentIds.length) {
    return activeAgentIds;
  }
  return activeAgentIds.filter((agentId) => taggedAgentIds.includes(agentId));
}
