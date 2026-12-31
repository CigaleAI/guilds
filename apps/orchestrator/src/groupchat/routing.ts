import { listAgents, type GuildAgentRow } from "../db/agents.js";
import { listGroupCursors, listGroupMessages, type GroupCursorRow, type GroupMessageRow } from "../db/group-chat.js";
import type { BoundQuery } from "../db/pg.js";
import type { MessageRouting } from "../db/schema/index.js";
import { writeLog } from "../observability/log.js";
import type { PendingAgent } from "./delivery.js";
import { addressedAgentIds, leavesRecipientsToRouting } from "./recipients.js";
import {
  serializeMessageDecision,
  serializeRecipientDecision,
  type GroupRouter,
  type MessageDecision,
  type RecipientDecision,
} from "./router.js";

/** How many recipient Choices one dispatcher pass starts for a guild at most. */
export const ROUTING_CALLS_PER_PASS = 4;
/** How many of a guild's recipient Choices are under way at once at most. */
export const ROUTING_CALLS_IN_FLIGHT = 2;

/** The db/ functions routing reads a guild's chat, members and cursors through. */
export type RoutingDatabase = {
  listGroupMessages: BoundQuery<typeof listGroupMessages>;
  listAgents: BoundQuery<typeof listAgents>;
  listGroupCursors: BoundQuery<typeof listGroupCursors>;
};

/** Whom an operator's post that names no agent selected, kept while a member it was offered to has yet to pass it. */
type Selection = {
  seq: number;
  decision: RecipientDecision;
  recipientIds: Set<string>;
  /** The members the post was offered to whose stored cursor is still behind it. */
  candidateIds: Set<string>;
};

/** The routing of the messages one dispatcher pass processed: the seq it reached, and each message's decision in sequence order. */
export type RoutedPrefix = { through_seq: number; decisions: MessageRouting[] };

/**
 * A guild's routing since the process started or its chat was last cleared: the selections still
 * owed to a member, by message id, the prefix its latest pass processed, and how many recipient
 * Choices it asked for and how many of them fell back.
 */
type GuildRouting = {
  selections: Map<number, Selection>;
  last: RoutedPrefix | null;
  calls: number;
  fallbacks: number;
};

/** What one pass routed: the seq it processed through, each message's decision, and whether messages past that seq wait for the next pass. */
export type Route = { throughSeq: number; decisions: MessageDecision[]; more: boolean };

/** A guild's chat as one pass routes it: its rows through the snapshot, its members, and the pending agents with the cursor each is planned from. */
type RoutedChat = { rows: GroupMessageRow[]; members: GuildAgentRow[]; pending: PendingAgent[] };

/** How a message's recipients were named: by the message itself, or by the routing decision that selected them. */
type DecisionSource = { direct: boolean; source: Omit<RecipientDecision, "names"> };

/** The bounds of one pass: the snapshot it routes through, and how many posts it may put to the router. */
type PassBounds = { snapshot: number; limit: number };

/** The posts one pass puts to the router, and the seq the pass processes through. */
type UndecidedRows = { undecided: GroupMessageRow[]; throughSeq: number };

/** The rows of a chat no pending agent has seen, and what the routing rules read of each. */
class UnseenMessages {
  readonly rows: GroupMessageRow[];
  private readonly bySeq: Map<number, GroupMessageRow>;
  private readonly memberIds: Set<string>;
  private readonly names: Map<string, string>;

  constructor(private readonly chat: RoutedChat) {
    const floor = Math.min(...chat.pending.map((agent) => agent.group_chat_delivered_through));
    this.rows = chat.rows.filter((row) => row.seq > floor);
    this.bySeq = new Map(chat.rows.map((row) => [Number(row.seq), row]));
    this.memberIds = new Set(chat.members.map((member) => member.id));
    this.names = new Map(chat.members.map((member) => [member.id, member.name]));
  }

  /** The pending agents the row may select: those behind it, less its author, to whom its own post is no question. */
  candidates(row: GroupMessageRow): PendingAgent[] {
    return this.chat.pending.filter(
      (agent) => agent.group_chat_delivered_through < row.seq && agent.id !== row.author_agent_id,
    );
  }

  routed(row: GroupMessageRow): boolean {
    return leavesRecipientsToRouting(row, this.bySeq, this.memberIds);
  }

  /** The row and the rows before it. */
  through(row: GroupMessageRow): GroupMessageRow[] {
    return this.chat.rows.filter((earlier) => earlier.seq <= row.seq);
  }

  /** The decision of a row that names its recipients itself. */
  named(row: GroupMessageRow): MessageDecision {
    return this.decision(row, { direct: true, source: { source: "tags" } }, addressedAgentIds(row, this.bySeq, this.memberIds));
  }

  /** The decision of a row routing selected for: its selection, less the members that left. */
  selected(row: GroupMessageRow, selection: Selection): MessageDecision {
    const ids = [...selection.recipientIds].filter((id) => this.memberIds.has(id));
    return this.decision(row, { direct: false, source: selection.decision }, ids);
  }

  private decision(row: GroupMessageRow, how: DecisionSource, ids: string[]): MessageDecision {
    return {
      seq: Number(row.seq),
      direct: how.direct,
      recipientIds: new Set(ids),
      decision: { ...how.source, names: new Set(ids.flatMap((id) => this.names.get(id) ?? [])) },
    };
  }
}

/** Drops each selection from the members whose stored cursor reached its message or who left, and the selections no member is owed. */
function releaseSelections(routing: GuildRouting, cursors: GroupCursorRow[]): void {
  const stored = new Map(cursors.map((row) => [row.id, Number(row.group_chat_delivered_through)]));
  for (const [messageId, selection] of routing.selections) {
    for (const candidateId of selection.candidateIds) {
      if ((stored.get(candidateId) ?? Infinity) >= selection.seq) {
        selection.candidateIds.delete(candidateId);
      }
    }
    if (!selection.candidateIds.size) {
      routing.selections.delete(messageId);
    }
  }
}

/**
 * The routed rows this pass puts to the router, and the seq the pass processes through: the
 * snapshot, or the row before the first one past `limit`.
 */
function undecidedRows(unseen: UnseenMessages, routing: GuildRouting, pass: PassBounds): UndecidedRows {
  const undecided: GroupMessageRow[] = [];
  for (const row of unseen.rows) {
    const decided = !unseen.routed(row) || routing.selections.has(Number(row.id)) || !unseen.candidates(row).length;
    if (!decided && undecided.length === pass.limit) {
      return { undecided, throughSeq: Number(row.seq) - 1 };
    }
    if (!decided) {
      undecided.push(row);
    }
  }
  return { undecided, throughSeq: pass.snapshot };
}

/** Each unseen row's decision through `throughSeq`, in sequence order; null when a routed row has no selection, its chat cleared meanwhile. */
function decisionsThrough(unseen: UnseenMessages, routing: GuildRouting, throughSeq: number): MessageDecision[] | null {
  const decisions: MessageDecision[] = [];
  for (const row of unseen.rows.filter((item) => item.seq <= throughSeq && unseen.candidates(item).length)) {
    const selection = unseen.routed(row) ? routing.selections.get(Number(row.id)) : null;
    if (selection === undefined) {
      return null;
    }
    decisions.push(selection === null ? unseen.named(row) : unseen.selected(row, selection));
  }
  return decisions;
}

/** One pass's routing of a guild: the routing it writes to, the router it asks, and the chat it reads. */
type RoutingPass = { guildId: string; routing: GuildRouting; router: GroupRouter; unseen: UnseenMessages; members: GuildAgentRow[] };

/**
 * Decides whom each message of a guild's chat selects. A message that names its recipients
 * selects them. An operator's post that names none is put to the router once, with the rows
 * before it, and keeps that selection until every member it was offered to has passed it.
 */
export class GroupRouting {
  private readonly guilds = new Map<string, GuildRouting>();

  constructor(
    private readonly db: RoutingDatabase,
    private readonly router: GroupRouter,
  ) {}

  /** The prefix the guild's latest pass routed; null before one routed a message. */
  last(guildId: string): RoutedPrefix | null {
    return this.guilds.get(guildId)?.last ?? null;
  }

  /** How many selections are kept for the guild. */
  kept(guildId: string): number {
    return this.guilds.get(guildId)?.selections.size ?? 0;
  }

  /** Forgets the guild's routing. A Choice still under way finds it replaced, and writes nothing. */
  clear(guildId: string): void {
    this.guilds.delete(guildId);
  }

  /** Releases the guild's selections its members have passed. */
  async release(guildId: string): Promise<void> {
    const routing = this.guilds.get(guildId);
    if (routing?.selections.size) {
      releaseSelections(routing, await this.db.listGroupCursors(guildId));
    }
  }

  /**
   * Routes the messages the `pending` agents have not seen, through `snapshot` or the last
   * message this pass may decide. Null when the chat was cleared meanwhile.
   */
  async route(guildId: string, pending: PendingAgent[], snapshot: number): Promise<Route | null> {
    const routing = this.guild(guildId);
    const rows = await this.db.listGroupMessages(guildId, { throughSeq: snapshot });
    const members = await this.db.listAgents(guildId);
    releaseSelections(routing, await this.db.listGroupCursors(guildId));
    const unseen = new UnseenMessages({ rows, members, pending });
    const router = (await this.router.forOrg?.(members[0]?.org_id ?? "")) ?? this.router;
    // Only a Choice is bounded: without one, routing a post costs no call.
    const limit = router.configured ? ROUTING_CALLS_PER_PASS : Infinity;
    const { undecided, throughSeq } = undecidedRows(unseen, routing, { snapshot, limit });
    const pass: RoutingPass = { guildId, routing, router, unseen, members };
    const select = async () => {
      for (let row = undecided.shift(); row !== undefined; row = undecided.shift()) {
        await this.select(pass, row);
      }
    };
    await Promise.all(Array.from({ length: ROUTING_CALLS_IN_FLIGHT }, select));
    const decisions = this.guilds.get(guildId) === routing ? decisionsThrough(unseen, routing, throughSeq) : null;
    if (decisions === null) {
      return null;
    }
    routing.last = { through_seq: throughSeq, decisions: decisions.map(serializeMessageDecision) };
    return { throughSeq, decisions, more: throughSeq < snapshot };
  }

  private guild(guildId: string): GuildRouting {
    let routing = this.guilds.get(guildId);
    if (routing === undefined) {
      routing = { selections: new Map(), last: null, calls: 0, fallbacks: 0 };
      this.guilds.set(guildId, routing);
    }
    return routing;
  }

  /** Puts one operator post that names no agent to the router, and keeps what it selected. */
  private async select(pass: RoutingPass, row: GroupMessageRow): Promise<void> {
    const { guildId, routing, router, unseen } = pass;
    const candidates = unseen.candidates(row);
    const started = Date.now();
    const decision = await router.recipients({
      rows: unseen.through(row),
      members: pass.members,
      pending: candidates,
      taggedNames: new Set(),
      // Every member the post is offered to: whom it reaches when no Choice decides.
      ruleNames: new Set(candidates.map((agent) => agent.name)),
    });
    if (this.guilds.get(guildId) !== routing) {
      return;
    }
    routing.selections.set(Number(row.id), {
      seq: Number(row.seq),
      decision,
      recipientIds: new Set(candidates.filter((agent) => decision.names.has(agent.name)).map((agent) => agent.id)),
      candidateIds: new Set(candidates.map((agent) => agent.id)),
    });
    routing.calls += router.configured ? 1 : 0;
    routing.fallbacks += decision.source === "fallback" ? 1 : 0;
    // A `none` verdict creates no run, so this line is its only trace.
    writeLog(
      "info",
      `group recipients for ${row.seq}: source=${decision.source} choice=${decision.choice ?? "-"}` +
        ` confidence=${decision.confidence?.toFixed(3) ?? "-"}` +
        ` names=${JSON.stringify(serializeRecipientDecision(decision).names)} latency_ms=${Date.now() - started}` +
        ` input_tokens=${decision.usage?.input_tokens ?? "-"} output_tokens=${decision.usage?.output_tokens ?? "-"}` +
        ` calls=${routing.calls} fallbacks=${routing.fallbacks}`,
      { guild_id: guildId, operation: "group.recipients" },
    );
  }
}
