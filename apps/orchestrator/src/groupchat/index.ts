import { AgentMessageLimitReached, GroupChatCleared, GroupObjectiveMissing, GroupReplyTargetMissing } from "../db/errors.js";
import { groupMessageItem, type GroupMessageView, type OperatorRequestView } from "../db/views.js";
import { AsyncEvent, EventQueue, type StreamEvent } from "../lib/event.js";
import { errorMessage, errorName, writeLog } from "../observability/log.js";
import { serializeMessageDecision, type GroupRouter, type MessageDecision } from "./router.js";
import { GroupRouting, type RoutedPrefix } from "./routing.js";
import { recognizedTags, type GroupTags } from "./tags.js";
import { wakeSeq } from "./wake.js";
import {
  DeliveryBusyError,
  DeliveryDisabledError,
  DeliveryCreateError,
  deliveriesToStart,
  interruptTargets,
  withActiveCursors,
  type ActiveDelivery,
  type DeliveryStart,
  type GroupDelivery,
  type GroupRunner,
  type PendingAgent,
} from "./delivery.js";
import { advanceGroupCursor,
  appendGroupChatError,
  clearGroupMessages,
  getGroupChatState,
  getGroupMessage,
  listGroupCursors,
  listGroupMessages,
  listPendingGroupAgents,
  postAgentGroupMessage,
  postUserGroupMessage,
  updateGroupAgentMessageLimit, type AskedRequest, type GroupChatStateRow, type GroupMessageRow } from "../db/group-chat.js";
import { getGuild, listGuilds } from "../db/guilds.js";
import { getAgent, listAgents } from "../db/agents.js";
import { getRun } from "../db/runs.js";
import type { GroupChatFailure } from "../db/schema/index.js";
import { bindQuery, type Queryable } from "../db/pg.js";
import { newId } from "../lib/ids.js";
import { positiveIntegerUpTo } from "../lib/numbers.js";
import { SETTING_LIMITS } from "../lib/setting-limits.js";

const EVENT_QUEUE_LIMIT = 4096;


export class GroupChatError extends Error {
  status: number;
  detail: string;

  constructor(status: number, detail: string) {
    super(detail);
    this.name = "GroupChatError";
    this.status = status;
    this.detail = detail;
  }
}

export function requireContent(content: string): string {
  if (!content || !content.trim()) {
    throw new GroupChatError(422, "content must contain non-whitespace text");
  }
  return content;
}

export function limitError(limit: number): string {
  return `ERROR: group chat is waiting for a user message after ${limit} consecutive agent messages`;
}

export const CLEARED_ERROR =
  "ERROR: the group chat was cleared after this run started; nothing was posted";

/** The operator posting: the user the message is written as. */
export type MessageAuthor = { id: string; name: string };

/** The db/ functions a guild's group chat is read and written through, on `db`. */
function groupChatDatabase(db: Queryable) {
  return {
    getGroupChatState: bindQuery(db, getGroupChatState),
    getGroupMessage: bindQuery(db, getGroupMessage),
    updateGroupAgentMessageLimit: bindQuery(db, updateGroupAgentMessageLimit),
    clearGroupMessages: bindQuery(db, clearGroupMessages),
    getGuild: bindQuery(db, getGuild),
    listGroupMessages: bindQuery(db, listGroupMessages),
    listGroupCursors: bindQuery(db, listGroupCursors),
    listAgents: bindQuery(db, listAgents),
    postUserGroupMessage: bindQuery(db, postUserGroupMessage),
    postAgentGroupMessage: bindQuery(db, postAgentGroupMessage),
    getRun: bindQuery(db, getRun),
    getAgent: bindQuery(db, getAgent),
    listPendingGroupAgents: bindQuery(db, listPendingGroupAgents),
    advanceGroupCursor: bindQuery(db, advanceGroupCursor),
    appendGroupChatError: bindQuery(db, appendGroupChatError),
    listGuilds: bindQuery(db, listGuilds),
  };
}

export type GroupChatDatabase = ReturnType<typeof groupChatDatabase>;

/** A group run starting: its agent, the agent's name while it runs, and the snapshot it sees. */
export type DeliveryStarted = { agent_id: string; agent_name: string | null; through_seq: number; run_id: string | null };

/** A group run that finished: its agent, and the snapshot it saw. */
export type DeliveryFinished = { agent_id: string; through_seq: number; run_id: string | null };

/** An agent's routine that was created, edited, paused, resumed or deleted. */
export type RoutinesChanged = { agent_id: string; action: string; schedule_id: string };

/** An objective that was opened or changed; without an id, any of the guild's may have changed. */
export type ObjectivesChanged = { objective_id?: string };

/** An agent's script that was written or deleted, by its name when the change names one. */
export type ScriptsChanged = { agent_id: string; action: string; name?: string };

/**
 * A note, file, or agent item the guild reaches that changed: its path, `agent` for an agent's
 * Prompt or Memory and `files` for a shared file when the change names it, and the agent whose item
 * or tool call it is when there is one.
 */
export type ArtifactsChanged = { path: string; scope?: "agent" | "files"; agent_id?: string };

/**
 * An agent's post from one of its runs. With `request`, the post asks an operator that question:
 * the names in its text select nobody, and the request is stored with the message.
 */
export type RunPost = {
  runId: string;
  agentId: string;
  guildId: string;
  agentName: string;
  content: string;
  request?: AskedRequest;
  /** The objective of the guild the post is linked to. */
  objectiveId?: string | undefined;
};

/**
 * An operator's post: its text, the seq of the message it replies to, and the objective it is
 * linked to. Without `objectiveId`, a reply takes the objective of the message it replies to;
 * null links none.
 */
export type UserPost = { content: string; replyToSeq?: number; objectiveId?: string | null };

/** What became of a run's post: the message it committed, or the tool error that says why nothing was posted. */
export type RunPostOutcome = { posted: GroupMessageView } | { refused: string };

const NO_TAGS: GroupTags = { names: [], agentIds: [], userIds: [] };

/** An issue that was created, resolved or reopened, and the agent that reported it when one did. */
export type IssuesChanged = { action: string; issue_id?: string; agent_id?: string };

/** What each event of a guild's stream carries. */
export type GuildEvents = {
  "group.message.committed": GroupMessageView;
  "group.cleared": GroupChatView;
  "group.limit_reached": GroupChatView;
  "group.idle": GroupChatView;
  "group.delivery.started": DeliveryStarted;
  "group.delivery.finished": DeliveryFinished;
  "group.delivery.failed": GroupChatFailure;
  "group.request.changed": OperatorRequestView;
  "guild.issues.changed": IssuesChanged;
  "guild.objectives.changed": ObjectivesChanged;
  "guild.artifacts.changed": ArtifactsChanged;
  "agent.routines.changed": RoutinesChanged;
  "agent.scripts.changed": ScriptsChanged;
};

/** One event of a guild's stream. */
export type GuildEvent = StreamEvent<GuildEvents>;

/** What runs on every guild event once the guild's streams have it. */
export type GuildEventObserver = (guildId: string, ...event: GuildEvent) => Promise<void>;

/** One group run a pass starts: its agent, the snapshot it sees, and the decisions that selected the agent. */
type PlannedDelivery = { agent: PendingAgent; throughSeq: number; decisions: MessageDecision[] };

/** What one pass decided: the runs to start, whether a selected agent waits for an instance, and whether another pass follows at once. */
type DispatchPlan = DeliveryStart<PlannedDelivery> & { more: boolean };

type DispatchHandle = {
  promise: Promise<void>;
  done(): boolean;
};

/** A group run under way as the chat's state names it. */
/** An agent in a group run, and the run it is responding in. */
export type ActiveAgent = Pick<ActiveDelivery, "id" | "name"> & { run_id: string };

/** A guild's group chat as its operators and streams see it: its counters, its runs, its last pick. */
export type GroupChatView = {
  guild_id: GroupChatStateRow["guild_id"];
  chat_seq: GroupChatStateRow["chat_seq"];
  agent_message_count: GroupChatStateRow["agent_message_count"];
  agent_message_limit: GroupChatStateRow["agent_message_limit"];
  dispatching: boolean;
  pending_agent_count: GroupChatStateRow["pending_agent_count"];
  active_agents: ActiveAgent[];
  limit_reached: boolean;
  errors: GroupChatStateRow["errors"];
  last_recipient_decision: RoutedPrefix | null;
};

/** What a group chat runs with beside its database: whether a guild is being deleted, and the recipient router. */
export type GroupChatServices = { is_deleting: (guildId: string) => boolean; router: GroupRouter };

export class GroupChat {
  db: GroupChatDatabase;
  _is_deleting: (guildId: string) => boolean;
  _runner: GroupRunner | null = null;
  _subs = new Map<string, Set<EventQueue<GuildEvent>>>();
  _observers: GuildEventObserver[] = [];
  _dispatch_tasks = new Map<string, DispatchHandle>();
  /** Each guild's group runs under way, by agent id. */
  _active = new Map<string, Map<string, ActiveDelivery>>();
  /** Set when something may let a guild's dispatcher start another run. */
  _kicks = new Map<string, AsyncEvent>();
  /** Whom each message selects. */
  routing: GroupRouting;

  constructor(db: GroupChatDatabase, options: GroupChatServices) {
    this.db = db;
    this._is_deleting = options.is_deleting;
    this.routing = new GroupRouting(db, options.router);
  }

  bind(runner: GroupRunner): void {
    this._runner = runner;
  }

  isDispatching(guildId: string): boolean {
    const task = this._dispatch_tasks.get(guildId);
    return task !== undefined && !task.done();
  }

  subscribe(guildId: string): EventQueue<GuildEvent> {
    const queue = new EventQueue<GuildEvent>();
    const listeners = this._subs.get(guildId) ?? new Set();
    listeners.add(queue);
    this._subs.set(guildId, listeners);
    return queue;
  }

  unsubscribe(guildId: string, queue: EventQueue<GuildEvent>): void {
    const listeners = this._subs.get(guildId);
    if (listeners) {
      listeners.delete(queue);
      if (!listeners.size) {
        this._subs.delete(guildId);
      }
    }
  }

  /** Runs `observer` on every guild event after the guild's streams get it. */
  observe(observer: GuildEventObserver): void {
    this._observers.push(observer);
  }

  async publish(guildId: string, ...event: GuildEvent): Promise<void> {
    for (const queue of [...(this._subs.get(guildId) ?? [])]) {
      if (queue.size >= EVENT_QUEUE_LIMIT) {
        queue.drop();
        this.unsubscribe(guildId, queue);
        continue;
      }
      await queue.put(event);
    }
    for (const observer of this._observers) {
      try {
        await observer(guildId, ...event);
      } catch (error) {
        writeLog("error", "group.observer_failed", { operation: "group.observer", guild_id: guildId }, error);
      }
    }
  }

  async wake(guildId: string): Promise<void> {
    if (this._runner === null || this._is_deleting(guildId)) {
      return;
    }
    if (this.isDispatching(guildId)) {
      this._kick(guildId).set();
      return;
    }
    const state = await this.state(guildId);
    if (state.pending_agent_count === 0) {
      return;
    }
    this._ensure_dispatch(guildId);
  }

  async resumeAll(): Promise<void> {
    if (this._runner === null || !this.db.listGuilds) {
      return;
    }
    for (const guild of await this.db.listGuilds()) {
      await this.wake(String(guild.id));
    }
  }

  async stopDispatchers(): Promise<void> {
    const handles = [...this._dispatch_tasks.values()];
    this._dispatch_tasks.clear();
    await Promise.allSettled(handles.map((handle) => handle.promise));
  }

  async state(guildId: string): Promise<GroupChatView> {
    const row = await this.db.getGroupChatState(guildId);
    if (row === null) {
      throw new GroupChatError(404, "guild not found");
    }
    return this._state_view(row);
  }

  async setLimit(guildId: string, limit: number): Promise<GroupChatView> {
    if (this._is_deleting(guildId)) {
      throw new GroupChatError(409, "guild is being deleted");
    }
    const accepted = positiveIntegerUpTo(
      SETTING_LIMITS.groupAgentMessageLimit, limit, (reason) => new GroupChatError(422, `agent_message_limit ${reason}`),
    );
    const row = await this.db.updateGroupAgentMessageLimit(guildId, accepted, new Date());
    if (row === null) {
      throw new GroupChatError(404, "guild not found");
    }
    return this._state_view(row);
  }

  /** Deletes the guild's public messages for everyone and tells open chats. */
  async clear(guildId: string): Promise<GroupChatView> {
    if (this._is_deleting(guildId)) {
      throw new GroupChatError(409, "guild is being deleted");
    }
    const row = await this.db.clearGroupMessages(guildId, new Date());
    if (row === null) {
      throw new GroupChatError(404, "guild not found");
    }
    this.routing.clear(guildId);
    const state = this._state_view(row);
    await this.publish(guildId, "group.cleared", state);
    return state;
  }

  async listMessages(guildId: string): Promise<GroupMessageView[]> {
    const guild = await this.db.getGuild(guildId);
    if (guild === null) {
      throw new GroupChatError(404, "guild not found");
    }
    return (await this.db.listGroupMessages(guildId)).map((row) => groupMessageItem(row));
  }

  /** Posts an operator message as `author`. An objective the guild does not have is 422, and nothing is posted. */
  async postUser(guildId: string, post: UserPost, author: MessageAuthor): Promise<GroupMessageView> {
    if (this._is_deleting(guildId)) {
      throw new GroupChatError(409, "guild is being deleted");
    }
    const text = requireContent(post.content);
    const tags = await this._tags(guildId, text);
    let row: GroupMessageRow | null;
    try {
      row = await this.db.postUserGroupMessage(
        {
          guildId,
          content: text,
          taggedNames: tags.names,
          taggedAgentIds: tags.agentIds,
          taggedUserIds: tags.userIds,
          authorName: author.name,
          authorUserId: author.id,
          replyToSeq: post.replyToSeq,
          objectiveId: post.objectiveId,
        },
        new Date(),
      );
    } catch (error) {
      if (error instanceof GroupReplyTargetMissing || error instanceof GroupObjectiveMissing) {
        throw new GroupChatError(422, error.message);
      }
      throw error;
    }
    if (row === null) {
      throw new GroupChatError(404, "guild not found");
    }
    const message = groupMessageItem(row);
    await this.committed(guildId, message);
    return message;
  }

  /**
   * Posts an operator message as `author`, then stops the group runs the message targets, so
   * they start again with it in view.
   */
  async postUserInterruption(guildId: string, post: UserPost, author: MessageAuthor): Promise<GroupMessageView> {
    const message = await this.postUser(guildId, post, author);
    const targetIds = await this._interrupt_targets(guildId, message);
    await this._interrupt(guildId, targetIds);
    return message;
  }

  /** Posts an agent's message from its run, and answers with what the tool call's result says. */
  async postFromRun(post: RunPost): Promise<string> {
    const outcome = await this.postRunMessage(post);
    return "refused" in outcome ? outcome.refused : `posted id=${outcome.posted.id} seq=${outcome.posted.seq}`;
  }

  /**
   * Commits an agent's post from its run under the chat's posting rules, and wakes delivery. An
   * objective the guild does not have is refused, and nothing is posted.
   */
  async postRunMessage(post: RunPost): Promise<RunPostOutcome> {
    const { runId, agentId, guildId, agentName, content } = post;
    if (this._is_deleting(guildId)) {
      throw new Error("guild is being deleted");
    }
    const text = content && content.trim() ? content : "";
    if (!text) {
      throw new Error("content must contain non-whitespace text");
    }
    const tags = post.request ? NO_TAGS : await this._tags(guildId, text);
    const run = await this.db.getRun(runId);
    if (run === null || run.agent_id !== agentId) {
      throw new Error("source run is not available");
    }
    const agent = await this.db.getAgent(agentId);
    if (agent === null || agent.guild_id !== guildId) {
      throw new Error("agent is not a member of this guild");
    }
    let row: GroupMessageRow | null;
    try {
      row = await this.db.postAgentGroupMessage(
        {
          guildId,
          agentId,
          authorName: agentName,
          sourceRunId: runId,
          content,
          taggedNames: tags.names,
          taggedAgentIds: tags.agentIds,
          taggedUserIds: tags.userIds,
          request: post.request,
          objectiveId: post.objectiveId,
        },
        new Date(),
      );
    } catch (error) {
      if (error instanceof GroupObjectiveMissing) {
        return { refused: `ERROR: objective_id: ${error.message}. Nothing was posted.` };
      }
      if (error instanceof AgentMessageLimitReached) {
        return { refused: limitError(error.limit) };
      }
      if (error instanceof GroupChatCleared) {
        return { refused: CLEARED_ERROR };
      }
      throw error;
    }
    if (row === null) {
      throw new Error("guild is not available");
    }
    const message = groupMessageItem(row);
    await this.committed(guildId, message);
    return { posted: message };
  }

  async _interrupt_targets(guildId: string, message: GroupMessageView): Promise<string[]> {
    if (message.tagged_agent_ids.length > 0 || message.reply_to_seq === null) {
      return message.tagged_agent_ids;
    }
    const replied = await this.db.getGroupMessage(guildId, message.reply_to_seq);
    if (replied?.author_type !== "agent" || replied.author_agent_id === null) {
      return [];
    }
    const members = await this.db.listAgents(guildId);
    return members.some((member) => member.id === replied.author_agent_id)
      ? [replied.author_agent_id]
      : [];
  }

  async _interrupt(guildId: string, taggedAgentIds: string[]): Promise<void> {
    const runner = this._runner;
    if (runner === null) {
      return;
    }
    const active = this._active_for(guildId);
    const targets = interruptTargets([...active.keys()], taggedAgentIds).flatMap((agentId) => {
      const delivery = active.get(agentId);
      return delivery ? [delivery] : [];
    });
    for (const delivery of targets) delivery.interrupted = true;
    await Promise.all(targets.map((delivery) => runner.cancelRun(delivery.runId)));
  }

  async _tags(guildId: string, text: string): Promise<GroupTags> {
    const members = await this.db.listAgents(guildId);
    const guild = await this.db.getGuild(guildId);
    return recognizedTags(text, members, guild ? guild.operators : []);
  }

  /** Tells the guild's streams of a message just committed, and wakes its delivery. */
  async committed(guildId: string, message: GroupMessageView): Promise<void> {
    await this.publish(guildId, "group.message.committed", message);
    const state = await this.state(guildId);
    if (state.limit_reached) {
      await this.publish(guildId, "group.limit_reached", state);
    }
    if (state.pending_agent_count === 0) {
      await this.publish(guildId, "group.idle", state);
    }
    await this.wake(guildId);
  }

  _ensure_dispatch(guildId: string): void {
    const task = this._dispatch_tasks.get(guildId);
    if (task !== undefined && !task.done()) {
      return;
    }
    let finished = false;
    const handle: DispatchHandle = {
      promise: Promise.resolve(),
      done: () => finished,
    };
    this._dispatch_tasks.set(guildId, handle);
    handle.promise = this._dispatch(guildId).finally(() => {
      finished = true;
      // A post that landed while the dispatcher was finishing found it still running.
      if (this._kick(guildId).isSet()) {
        void this.wake(guildId);
      }
    });
  }

  _kick(guildId: string): AsyncEvent {
    let kick = this._kicks.get(guildId);
    if (kick === undefined) {
      kick = new AsyncEvent();
      this._kicks.set(guildId, kick);
    }
    return kick;
  }

  _active_for(guildId: string): Map<string, ActiveDelivery> {
    let active = this._active.get(guildId);
    if (active === undefined) {
      active = new Map();
      this._active.set(guildId, active);
    }
    return active;
  }

  /**
   * Starts a run for every pending agent that may start now, and waits until something changes:
   * a post, a run ending, or a busy agent's instance coming free. Each agent has at most one
   * group run.
   */
  async _dispatch(guildId: string): Promise<void> {
    const current = this._dispatch_tasks.get(guildId);
    try {
      let more = true;
      while (more && !this._is_deleting(guildId) && this._runner !== null) {
        more = await this._dispatch_step(guildId, this._runner);
      }
      await this.routing.release(guildId);
      await this.publish(guildId, "group.idle", await this.state(guildId));
    } catch (error) {
      writeLog(
        "error",
        "group dispatch failed",
        {
          guild_id: guildId,
          operation: "group.dispatch",
          error_type: error instanceof Error ? error.name : "Error",
        },
        error,
      );
    } finally {
      await Promise.allSettled([...this._active_for(guildId).values()].map((item) => item.task));
      this._active.delete(guildId);
      if (this._dispatch_tasks.get(guildId) === current) {
        this._dispatch_tasks.delete(guildId);
      }
    }
  }

  /** One pass of the dispatcher; false once nothing is pending, under way, or waiting on a lock. */
  async _dispatch_step(guildId: string, runner: GroupRunner): Promise<boolean> {
    const kick = this._kick(guildId);
    kick.clear();
    const seen = runner.lockGeneration;
    const active = this._active_for(guildId);
    const snapshot = (await this.state(guildId)).chat_seq;
    const pending = withActiveCursors(
      await this.db.listPendingGroupAgents(guildId, snapshot),
      active,
      snapshot,
    );
    const plan: DispatchPlan = pending.length
      ? await this._plan(guildId, pending, snapshot, runner)
      : { start: [], waitsForRelease: false, more: false };
    for (const planned of plan.start) {
      this._start_delivery(guildId, planned);
    }
    if (plan.more) {
      // Messages past this pass wait for the next one; the event loop runs in between.
      await new Promise((resolve) => setImmediate(resolve));
      return true;
    }
    if (!active.size && !plan.waitsForRelease) {
      return false;
    }
    const release = plan.waitsForRelease ? [runner.waitForLockRelease(seen)] : [];
    await Promise.race([kick.wait(), ...release]);
    return true;
  }

  /**
   * Routes the unseen messages, moves each agent none of them selects to the seq the pass
   * processed, and says which selected agents start. An agent in a group run keeps its cursor
   * until that run ends.
   */
  async _plan(
    guildId: string,
    pending: PendingAgent[],
    snapshot: number,
    runner: GroupRunner,
  ): Promise<DispatchPlan> {
    const route = await this.routing.route(guildId, pending, snapshot);
    if (route === null) {
      return { start: [], waitsForRelease: false, more: true };
    }
    const active = this._active_for(guildId);
    const planned = new Map<string, PlannedDelivery>();
    for (const agent of pending) {
      const decisions = route.decisions.filter(
        (decision) => decision.seq > agent.group_chat_delivered_through && decision.recipientIds.has(agent.id),
      );
      if (decisions.length) {
        planned.set(agent.id, { agent, throughSeq: route.throughSeq, decisions });
      } else if (!active.has(agent.id)) {
        await this.db.advanceGroupCursor(agent.id, route.throughSeq);
      }
    }
    const actionable = pending.filter((agent) => planned.has(agent.id));
    const tagged = new Set(
      actionable
        .filter((agent) => planned.get(agent.id)?.decisions.some((decision) => decision.direct))
        .map((agent) => agent.name),
    );
    const canTake = await Promise.all(actionable.map((agent) => runner.canTakeGroupDelivery(agent.id)));
    const available = new Set(actionable.filter((_, index) => canTake[index]).map((agent) => agent.id));
    const plan = deliveriesToStart({ actionable, tagged, active, available });
    return {
      start: plan.start.flatMap((agent) => planned.get(agent.id) ?? []),
      waitsForRelease: plan.waitsForRelease,
      more: route.more,
    };
  }

  _start_delivery(guildId: string, planned: PlannedDelivery): void {
    const { agent, throughSeq, decisions } = planned;
    const active = this._active_for(guildId);
    const delivery: ActiveDelivery = {
      id: agent.id,
      name: agent.name,
      throughSeq,
      runId: newId("r"),
      interrupted: false,
    };
    active.set(delivery.id, delivery);
    const addressed = decisions.map((decision) => ({ seq: decision.seq, direct: decision.direct }));
    delivery.task = this._deliver(guildId, {
      agentId: delivery.id,
      throughSeq,
      addressed,
      recipients: { wake_seq: wakeSeq(addressed), decisions: decisions.map(serializeMessageDecision) },
      runId: delivery.runId,
      interrupted: () => delivery.interrupted,
    }).finally(() => {
      active.delete(delivery.id);
      this._kick(guildId).set();
    });
  }

  async _deliver(guildId: string, delivery: GroupDelivery): Promise<void> {
    const runner = this._runner;
    if (runner === null) {
      return;
    }
    const active = this._active_for(guildId).get(delivery.agentId);
    await this.publish(guildId, "group.delivery.started", {
      agent_id: delivery.agentId,
      agent_name: active?.name ?? null,
      through_seq: delivery.throughSeq,
      run_id: delivery.runId ?? null,
    });
    const seen = runner.lockGeneration;
    try {
      await runner.deliverGroupRun(delivery);
      await this.db.advanceGroupCursor(delivery.agentId, delivery.throughSeq);
      await this.publish(guildId, "group.delivery.finished", {
        agent_id: delivery.agentId,
        through_seq: delivery.throughSeq,
        run_id: delivery.runId ?? null,
      });
    } catch (error) {
      await this._delivery_error(guildId, delivery, { error, seen });
    }
  }

  /**
   * A busy delivery waits for the release it awaits, its cursor kept. A disabled agent's delivery
   * is put off: its cursor stays, so the chat delivers to it once its blocking issue is resolved.
   * Any other failure is recorded and moves on.
   */
  async _delivery_error(
    guildId: string,
    delivery: GroupDelivery,
    failure: { error: unknown; seen: number },
  ): Promise<void> {
    const { error, seen } = failure;
    if (error instanceof DeliveryBusyError) {
      const { awaited } = error;
      await (awaited.release === "slot" ? this._runner?.waitForSlotRelease(awaited.seen) : this._runner?.waitForLockRelease(seen));
      return;
    }
    if (error instanceof DeliveryDisabledError) {
      return;
    }
    if (!(error instanceof DeliveryCreateError)) {
      writeLog(
        "error",
        "group delivery failed",
        {
          guild_id: guildId,
          agent_id: delivery.agentId,
          operation: "group.delivery",
          error_type: error instanceof Error ? error.name : "Error",
        },
        error,
      );
    }
    await this._delivery_failed(guildId, delivery, error);
  }

  /** Records the failure with the messages the delivery was addressed with, and moves the agent past its snapshot. */
  async _delivery_failed(guildId: string, delivery: GroupDelivery, cause: unknown): Promise<void> {
    const now = new Date();
    const entry: GroupChatFailure = {
      at: now.toISOString(),
      agent_id: delivery.agentId,
      operation: "group.delivery",
      error_type: errorName(cause),
      message: errorMessage(cause),
      seqs: delivery.addressed.map((message) => message.seq),
    };
    await this.db.appendGroupChatError(guildId, entry, now);
    await this.db.advanceGroupCursor(delivery.agentId, delivery.throughSeq);
    await this.publish(guildId, "group.delivery.failed", entry);
  }

  _state_view(row: GroupChatStateRow): GroupChatView {
    const count = row.agent_message_count;
    const limit = row.agent_message_limit;
    const guildId = row.guild_id;
    const active = [...(this._active.get(guildId)?.values() ?? [])];
    return {
      guild_id: guildId,
      chat_seq: row.chat_seq,
      agent_message_count: count,
      agent_message_limit: limit,
      dispatching: this.isDispatching(guildId),
      pending_agent_count: row.pending_agent_count,
      active_agents: active.map((delivery) => ({ id: delivery.id, name: delivery.name, run_id: delivery.runId })),
      limit_reached: count >= limit,
      errors: row.errors,
      last_recipient_decision: this.routing.last(guildId),
    };
  }
}

/** The group chats of guilds, read and written on `db` and run with `services`. */
export function guildGroupChat(db: Queryable, services: GroupChatServices): GroupChat {
  return new GroupChat(groupChatDatabase(db), services);
}
