import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { AgentMessageLimitReached, GroupChatCleared, GroupReplyTargetMissing } from "../../src/db/errors.js";
import type { GroupMessageRow, NewAgentGroupMessage, NewUserGroupMessage } from "../../src/db/group-chat.js";
import { groupMessageRow } from "../helpers/group-chat.js";
import { groupMessageItem } from "../../src/db/views.js";
import {
  CLEARED_ERROR,
  GroupChat,
  GroupChatError,
  limitError,
  type MessageAuthor,
} from "../../src/groupchat/index.js";
import {
  DeliveryCreateError,
  DeliveryDisabledError,
  deliveriesToStart,
  interruptTargets,
  withActiveCursors,
  type ActiveDelivery,
  type GroupDelivery,
  type GroupRunner,
} from "../../src/groupchat/delivery.js";
import {
  CONTEXT_HISTORY_LIMIT,
  defaultHistoryRows,
  groupChatHistory,
  historyCandidateRows,
} from "../../src/groupchat/history.js";
import { parseTags, recognizedTags } from "../../src/groupchat/tags.js";
import { groupChatUserMessage, wakeSeq } from "../../src/groupchat/wake.js";
import { AsyncEvent, sleep } from "../../src/lib/event.js";
import { AsyncLock } from "../../src/lib/lock.js";
import { orchestratorRoot } from "../../src/lib/paths.js";
import { invokeTool } from "../../src/toolbox/index.js";
import type { GroupRouter } from "../../src/groupchat/router.js";
import { createTypeSafeClient } from "../../src/typesafe/client.js";
import { createGroupRouter } from "../../src/typesafe/group.js";
import { toolFixture } from "../helpers/toolbox.js";
import { overflowStream, sseApp } from "../helpers/sse.js";

const OPERATOR: MessageAuthor = { id: "user_1", name: "user" };

class MemoryGroupDB {
  private readonly lock = new AsyncLock();
  guilds: Record<string, Record<string, unknown>> = {};
  agents: Record<string, Record<string, unknown>> = {};
  runs: Record<string, Record<string, unknown>> = {};
  messages: Array<Record<string, unknown>> = [];
  /** Agents an open blocking issue disables: the chat does not list them as pending. */
  disabledAgents = new Set<string>();
  private nextId = 1;
  private created = 0;

  addGuild(guildId: string, options: { seq?: number; limit?: number } = {}): void {
    this.guilds[guildId] = {
      id: guildId,
      group_chat_seq: options.seq ?? 0,
      group_agent_message_count: 0,
      group_agent_message_limit: options.limit ?? 20,
      group_chat_errors: [],
      group_chat_cleared_at: null,
    };
  }

  addAgent(
    agentId: string,
    guildId: string,
    name: string,
    options: { deliveredThrough?: number } = {},
  ): void {
    const seq = Number(this.guilds[guildId]?.group_chat_seq ?? 0);
    this.created += 1;
    this.agents[agentId] = {
      id: agentId,
      guild_id: guildId,
      name,
      focus: "",
      prompt: "",
      created_at: this.created,
      group_chat_delivered_through:
        options.deliveredThrough === undefined ? seq : options.deliveredThrough,
    };
  }

  addRun(runId: string, agentId: string, createdAt = new Date(0)): void {
    this.runs[runId] = { id: runId, agent_id: agentId, created_at: createdAt };
  }

  runPredatesClear(guildId: string, runId: string): boolean {
    const cleared = this.guilds[guildId]?.group_chat_cleared_at as Date | null;
    const started = this.runs[runId]?.created_at as Date | undefined;
    return cleared !== null && started !== undefined && started < cleared;
  }

  async getGuild(guildId: string) {
    return this.guilds[guildId] ?? null;
  }

  async getAgent(agentId: string) {
    return this.agents[agentId] ?? null;
  }

  async listAgents(guildId: string) {
    return Object.values(this.agents).filter((agent) => agent.guild_id === guildId);
  }

  async getRun(runId: string) {
    return this.runs[runId] ?? null;
  }

  async getGroupChatState(guildId: string) {
    const guild = this.guilds[guildId];
    if (!guild) {
      return null;
    }
    const seq = Number(guild.group_chat_seq);
    const pending = Object.values(this.agents).filter(
      (agent) =>
        agent.guild_id === guildId &&
        !this.disabledAgents.has(String(agent.id)) &&
        Number(agent.group_chat_delivered_through) < seq,
    ).length;
    return {
      guild_id: guildId,
      chat_seq: seq,
      agent_message_count: guild.group_agent_message_count,
      agent_message_limit: guild.group_agent_message_limit,
      errors: guild.group_chat_errors,
      pending_agent_count: pending,
    };
  }

  async updateGroupAgentMessageLimit(guildId: string, limit: number, _now: Date) {
    const guild = this.guilds[guildId];
    if (!guild) {
      return null;
    }
    guild.group_agent_message_limit = limit;
    return this.getGroupChatState(guildId);
  }

  async clearGroupMessages(guildId: string, now: Date) {
    const guild = this.guilds[guildId];
    if (!guild) {
      return null;
    }
    this.messages = this.messages.filter((row) => row.guild_id !== guildId);
    guild.group_agent_message_count = 0;
    guild.group_chat_errors = [];
    guild.group_chat_cleared_at = now;
    for (const agent of Object.values(this.agents)) {
      if (agent.guild_id === guildId) {
        agent.group_chat_delivered_through = guild.group_chat_seq;
      }
    }
    return this.getGroupChatState(guildId);
  }

  async getGroupMessage(guildId: string, seq: number) {
    return (
      this.messages.find((row) => row.guild_id === guildId && Number(row.seq) === seq) ?? null
    );
  }

  async listGroupMessages(guildId: string, options: { throughSeq?: number | null } = {}) {
    let rows = this.messages.filter((row) => row.guild_id === guildId);
    if (options.throughSeq !== undefined && options.throughSeq !== null) {
      rows = rows.filter((row) => Number(row.seq) <= options.throughSeq!);
    }
    return rows;
  }

  async listPendingGroupAgents(guildId: string, chatSeq: number) {
    const pending = Object.values(this.agents).filter(
      (agent) =>
        agent.guild_id === guildId &&
        !this.disabledAgents.has(String(agent.id)) &&
        Number(agent.group_chat_delivered_through) < chatSeq,
    );
    pending.sort(
      (left, right) =>
        Number(left.group_chat_delivered_through) - Number(right.group_chat_delivered_through) ||
        Number(left.created_at) - Number(right.created_at),
    );
    return pending;
  }

  async listGroupCursors(guildId: string) {
    return Object.values(this.agents).filter((agent) => agent.guild_id === guildId);
  }

  async advanceGroupCursor(agentId: string, seq: number) {
    const agent = this.agents[agentId];
    if (!agent) {
      return;
    }
    agent.group_chat_delivered_through = Math.max(Number(agent.group_chat_delivered_through), seq);
  }

  async appendGroupChatError(guildId: string, entry: Record<string, unknown>, _now: Date) {
    const guild = this.guilds[guildId];
    if (!guild) {
      return [];
    }
    guild.group_chat_errors = [...((guild.group_chat_errors as unknown[]) ?? []), entry];
    return guild.group_chat_errors as unknown[];
  }

  async postUserGroupMessage(input: NewUserGroupMessage, now: Date) {
    const {
      guildId,
      content,
      taggedNames,
      taggedAgentIds,
      taggedUserIds,
      authorName,
      replyToSeq,
    } = input;
    return this.lock.run(async () => {
      const guild = this.guilds[guildId];
      if (!guild) {
        return null;
      }
      const targetSeq = replyToSeq ?? null;
      if (
        targetSeq !== null &&
        !this.messages.some((row) => row.guild_id === guildId && Number(row.seq) === targetSeq)
      ) {
        throw new GroupReplyTargetMissing(targetSeq);
      }
      guild.group_chat_seq = Number(guild.group_chat_seq) + 1;
      guild.group_agent_message_count = 0;
      return this.insert(
        guildId,
        Number(guild.group_chat_seq),
        "user",
        authorName ?? "user",
        null,
        null,
        content,
        taggedNames,
        taggedAgentIds,
        taggedUserIds,
        now,
        targetSeq,
      );
    });
  }

  async postAgentGroupMessage(input: NewAgentGroupMessage, now: Date) {
    const {
      guildId,
      agentId,
      authorName,
      sourceRunId,
      content,
      taggedNames,
      taggedAgentIds,
      taggedUserIds,
    } = input;
    return this.lock.run(async () => {
      const guild = this.guilds[guildId];
      if (!guild) {
        return null;
      }
      const limit = Number(guild.group_agent_message_limit);
      if (this.runPredatesClear(guildId, sourceRunId)) {
        throw new GroupChatCleared();
      }
      if (Number(guild.group_agent_message_count) >= limit) {
        throw new AgentMessageLimitReached(limit);
      }
      guild.group_chat_seq = Number(guild.group_chat_seq) + 1;
      guild.group_agent_message_count = Number(guild.group_agent_message_count) + 1;
      const seq = Number(guild.group_chat_seq);
      return this.insert(
        guildId,
        seq,
        "agent",
        authorName,
        agentId,
        sourceRunId,
        content,
        taggedNames,
        taggedAgentIds,
        taggedUserIds,
        now,
      );
    });
  }

  private insert(
    guildId: string,
    seq: number,
    authorType: string,
    authorName: string,
    authorAgentId: string | null,
    sourceRunId: string | null,
    content: string,
    taggedNames: string[],
    taggedAgentIds: string[],
    taggedUserIds: string[],
    now: Date,
    replyToSeq: number | null = null,
  ) {
    const row = {
      id: this.nextId,
      guild_id: guildId,
      seq,
      author_type: authorType,
      author_name: authorName,
      author_agent_id: authorAgentId,
      source_run_id: sourceRunId,
      reply_to_seq: replyToSeq,
      content,
      tagged_names: taggedNames,
      tagged_agent_ids: taggedAgentIds,
      tagged_user_ids: taggedUserIds,
      created_at: now,
    };
    this.nextId += 1;
    this.messages.push(row);
    return row;
  }
}

/** A router without a key, as a box without the System One key has: the chat keeps to its tag rules. */
const TAG_RULES_ROUTER: GroupRouter = {
  configured: false,
  recipients: async ({ pending }) => ({
    source: "tags",
    names: new Set(pending.map((agent) => agent.name)),
  }),
  history: async ({ rows }) => ({ source: "limit", rows }),
};

function chatFor(
  db: MemoryGroupDB,
  deleting: Set<string> = new Set(),
  router: GroupRouter = TAG_RULES_ROUTER,
): GroupChat {
  return new GroupChat(db as never, {
    is_deleting: (guildId) => deleting.has(guildId),
    router,
  });
}

function seedWithRouter(router: GroupRouter): { db: MemoryGroupDB; chat: GroupChat } {
  const db = new MemoryGroupDB();
  db.addGuild("guild_1");
  db.addAgent("a_1", "guild_1", "researcher");
  db.addAgent("a_2", "guild_1", "writer");
  db.addRun("r_1", "a_1");
  db.addRun("r_2", "a_2");
  return { db, chat: chatFor(db, new Set(), router) };
}

function choiceEvaluate(
  choice: string,
  options: { confidence?: number; onCriteria?: (names: string[]) => void } = {},
) {
  const confidence = options.confidence ?? 0.9;
  return createGroupRouter({
    client: createTypeSafeClient({
      evaluate: async ({ questions }) => {
        const question = questions.recipient;
        if (question?.type === "choice") {
          options.onCriteria?.(Object.keys(question.criteria));
        }
        return {
          model: "jev-latest",
          answers: {
            recipient: {
              type: "choice" as const,
              choice,
              probabilities: { [choice]: confidence },
              confidence,
            },
          },
        };
      },
    }),
  });
}

function seed(limit = 20): { db: MemoryGroupDB; chat: GroupChat } {
  const db = new MemoryGroupDB();
  db.addGuild("guild_1", { limit });
  db.addAgent("a_1", "guild_1", "researcher");
  db.addAgent("a_2", "guild_1", "writer");
  db.addRun("r_1", "a_1");
  db.addRun("r_2", "a_2");
  return { db, chat: chatFor(db) };
}

class FakeRunner implements GroupRunner {
  busy = new Set<string>();
  deliveries: Array<[string, number]> = [];
  /** The seqs each delivery was addressed with, in the order the deliveries ended. */
  addressed: number[][] = [];
  /** Each delivery as the dispatcher handed it over, in the order the deliveries started. */
  handed: GroupDelivery[] = [];
  fail_agents = new Set<string>();
  /** Agents whose delivery finds them disabled by a blocking issue, with what happens as it does. */
  disabled = new Map<string, () => void>();
  lockGeneration = 0;
  private readonly lockEvent = new AsyncEvent();
  gate: AsyncEvent | null = null;
  /** Holds one agent's runs open until set; a cancel sets it. */
  gates = new Map<string, AsyncEvent>();
  started: string[] = [];
  cancelled: string[] = [];

  async canTakeGroupDelivery(agentId: string): Promise<boolean> {
    return !this.busy.has(agentId);
  }

  async waitForLockRelease(seen: number): Promise<void> {
    while (this.lockGeneration <= seen) {
      this.lockEvent.clear();
      if (this.lockGeneration > seen) {
        return;
      }
      await this.lockEvent.wait();
    }
  }

  async waitForSlotRelease(): Promise<void> {
    throw new Error("this runner refuses no delivery for capacity");
  }

  release(): void {
    this.lockGeneration += 1;
    this.lockEvent.set();
  }

  async deliverGroupRun(delivery: GroupDelivery): Promise<void> {
    const { agentId, throughSeq } = delivery;
    if (this.fail_agents.has(agentId)) {
      throw new DeliveryCreateError("invalid prompt files");
    }
    const becameDisabled = this.disabled.get(agentId);
    if (becameDisabled) {
      becameDisabled();
      throw new DeliveryDisabledError("agent is disabled by a blocking issue");
    }
    this.started.push(agentId);
    this.handed.push(delivery);
    if (delivery.runId) this.runIds.set(agentId, delivery.runId);
    const gate = this.gates.get(agentId) ?? this.gate;
    if (gate) {
      await gate.wait();
    }
    this.deliveries.push([agentId, throughSeq]);
    this.addressed.push(delivery.addressed.map((message) => message.seq));
  }

  /** The run id each started delivery was given, by agent. */
  runIds = new Map<string, string>();

  async cancelRun(runId: string): Promise<void> {
    const agentId = [...this.runIds].find(([, id]) => id === runId)?.[0];
    if (agentId === undefined) return;
    this.cancelled.push(agentId);
    this.gates.get(agentId)?.set();
  }
}

async function waitStarted(runner: FakeRunner, count: number): Promise<void> {
  for (let attempt = 0; attempt < 50 && runner.started.length < count; attempt += 1) {
    await sleep(10);
  }
}

function activeDelivery(id: string, throughSeq: number): ActiveDelivery {
  return { id, name: id, throughSeq, runId: `r_${id}`, interrupted: false };
}

async function waitDispatch(chat: GroupChat, guildId = "guild_1"): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const handle = chat._dispatch_tasks.get(guildId);
    if (handle) {
      await handle.promise;
      return;
    }
    await sleep(10);
  }
  const handle = chat._dispatch_tasks.get(guildId);
  if (handle) {
    await handle.promise;
  }
}

function chatRow(seq: number, content: string, author = "user"): GroupMessageRow {
  const agent = author !== "user";
  return groupMessageRow(seq, {
    author_type: agent ? "agent" : "user",
    author_name: author,
    author_agent_id: agent ? "a_1" : null,
    content,
  });
}

describe("groupchat", { concurrency: 1 }, () => {
  test("user_post_makes_every_agent_pending", async () => {
    const { chat } = seed();
    const message = await chat.postUser("guild_1", { content: "Plan the release." }, OPERATOR);
    assert.equal(message.seq, 1);
    assert.equal(message.author_type, "user");
    assert.equal(message.author_name, "user");
    const state = await chat.state("guild_1");
    assert.equal(state.chat_seq, 1);
    assert.equal(state.pending_agent_count, 2);
    assert.equal(state.agent_message_count, 0);
    assert.equal(state.dispatching, false);
  });

  test("user_post_snapshots_author_name", async () => {
    const { chat } = seed();
    const message = await chat.postUser("guild_1", { content: "From ada." }, { id: "user_ada", name: "ada" });
    assert.equal(message.author_type, "user");
    assert.equal(message.author_name, "ada");
  });

  test("posting_agent_leaves_own_cursor_to_the_dispatcher", async () => {
    const { db, chat } = seed();
    await chat.postUser("guild_1", { content: "Plan the release." }, OPERATOR);
    const ack = await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "I found the constraints." });
    assert.equal(ack, "posted id=2 seq=2");
    // A post says who wrote it, not that its author read what came before.
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 0);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 0);
    const state = await chat.state("guild_1");
    assert.equal(state.pending_agent_count, 2);
    assert.equal(state.agent_message_count, 1);
    const listed = await chat.listMessages("guild_1");
    assert.deepEqual(
      listed.map((item) => item.author_type),
      ["user", "agent"],
    );
    assert.equal(listed[1]?.author_name, "researcher");
    assert.equal(listed[1]?.source_run_id, "r_1");
  });

  test("user_post_resets_agent_message_count", async () => {
    const { chat } = seed();
    await chat.postUser("guild_1", { content: "start" }, OPERATOR);
    await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "one" });
    await chat.postUser("guild_1", { content: "continue" }, OPERATOR);
    const state = await chat.state("guild_1");
    assert.equal(state.agent_message_count, 0);
    assert.equal(state.chat_seq, 3);
  });

  test("nth_agent_message_commits_and_next_is_rejected", async () => {
    const { chat } = seed(2);
    await chat.postUser("guild_1", { content: "start" }, OPERATOR);
    await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "one" });
    await chat.postFromRun({ runId: "r_2", agentId: "a_2", guildId: "guild_1", agentName: "writer", content: "two" });
    const rejected = await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "three" });
    assert.equal(rejected, limitError(2));
    const listed = await chat.listMessages("guild_1");
    assert.deepEqual(
      listed.map((item) => item.seq),
      [1, 2, 3],
    );
    const state = await chat.state("guild_1");
    assert.equal(state.limit_reached, true);
    assert.equal(state.agent_message_count, 2);
  });

  test("concurrent_user_posts_get_unique_sequences", async () => {
    const { chat } = seed();
    const results = await Promise.all([
      chat.postUser("guild_1", { content: "one" }, OPERATOR),
      chat.postUser("guild_1", { content: "two" }, OPERATOR),
      chat.postUser("guild_1", { content: "three" }, OPERATOR),
    ]);
    assert.deepEqual(
      results.map((item) => Number(item.seq)).sort((a, b) => a - b),
      [1, 2, 3],
    );
    assert.equal(new Set(results.map((item) => item.id)).size, 3);
  });

  test("empty_guild_post_publishes_idle", async () => {
    const db = new MemoryGroupDB();
    db.addGuild("guild_1");
    const chat = chatFor(db);
    const queue = chat.subscribe("guild_1");
    await chat.postUser("guild_1", { content: "hello" }, OPERATOR);
    const events: Array<[string, Record<string, unknown>]> = [];
    while (!queue.empty()) {
      events.push(await queue.get());
    }
    assert.deepEqual(
      events.map(([name]) => name),
      ["group.message.committed", "group.idle"],
    );
  });

  test("limit_reached_publishes_notice", async () => {
    const { chat } = seed(1);
    const queue = chat.subscribe("guild_1");
    await chat.postUser("guild_1", { content: "start" }, OPERATOR);
    await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "one" });
    const events: Array<[string, Record<string, unknown>]> = [];
    while (!queue.empty()) {
      events.push(await queue.get());
    }
    const names = events.map(([name]) => name);
    assert.ok(names.includes("group.limit_reached"));
  });

  test("post_rejected_while_deleting", async () => {
    const { db } = seed();
    const chat = chatFor(db, new Set(["guild_1"]));
    await assert.rejects(
      () => chat.postUser("guild_1", { content: "nope" }, OPERATOR),
      (error: unknown) => {
        assert.ok(error instanceof GroupChatError);
        assert.equal(error.status, 409);
        return true;
      },
    );
  });

  test("blank_content_is_rejected", async () => {
    const { chat } = seed();
    await assert.rejects(
      () => chat.postUser("guild_1", { content: "   " }, OPERATOR),
      (error: unknown) => {
        assert.ok(error instanceof GroupChatError);
        assert.equal(error.status, 422);
        return true;
      },
    );
  });

  test("set_limit_requires_positive_integer", async () => {
    const { chat } = seed();
    await assert.rejects(
      () => chat.setLimit("guild_1", 0),
      (error: unknown) => {
        assert.ok(error instanceof GroupChatError);
        assert.equal(error.status, 422);
        return true;
      },
    );
    const state = await chat.setLimit("guild_1", 5);
    assert.equal(state.agent_message_limit, 5);
  });

  test("clear_deletes_messages_and_keeps_the_sequence", async () => {
    const { chat } = seed();
    await chat.postUser("guild_1", { content: "first" }, OPERATOR);
    await chat.postUser("guild_1", { content: "second" }, OPERATOR);
    const state = await chat.clear("guild_1");
    assert.equal(state.chat_seq, 2);
    assert.deepEqual(await chat.listMessages("guild_1"), []);
    const next = await chat.postUser("guild_1", { content: "after the clear" }, OPERATOR);
    assert.equal(next.seq, 3);
    assert.deepEqual(
      (await chat.listMessages("guild_1")).map((item) => item.content),
      ["after the clear"],
    );
  });

  test("clear_catches_up_members_and_resets_the_agent_budget", async () => {
    const { db, chat } = seed(1);
    await chat.postUser("guild_1", { content: "start" }, OPERATOR);
    await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "one" });
    await db.appendGroupChatError("guild_1", { message: "boom" }, new Date());
    const state = await chat.clear("guild_1");
    assert.equal(state.pending_agent_count, 0);
    assert.equal(state.agent_message_count, 0);
    assert.equal(state.limit_reached, false);
    assert.deepEqual(state.errors, []);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 2);
  });

  test("clear_publishes_cleared_with_the_state", async () => {
    const { chat } = seed();
    await chat.postUser("guild_1", { content: "start" }, OPERATOR);
    const queue = chat.subscribe("guild_1");
    await chat.clear("guild_1");
    const [name, data] = await queue.get();
    assert.equal(name, "group.cleared");
    assert.equal(data.chat_seq, 1);
  });

  test("clear_is_refused_while_deleting_or_missing", async () => {
    const { db } = seed();
    const refusedWith = (status: number) => (error: unknown) => {
      assert.ok(error instanceof GroupChatError);
      assert.equal(error.status, status);
      return true;
    };
    await assert.rejects(() => chatFor(db, new Set(["guild_1"])).clear("guild_1"), refusedWith(409));
    await assert.rejects(() => chatFor(db).clear("guild_missing"), refusedWith(404));
  });

  test("run_started_before_clear_cannot_post", async () => {
    const { chat } = seed();
    await chat.postUser("guild_1", { content: "start" }, OPERATOR);
    await chat.clear("guild_1");
    const refused = await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "stale reply" });
    assert.equal(refused, CLEARED_ERROR);
    assert.deepEqual(await chat.listMessages("guild_1"), []);
  });

  test("run_started_after_clear_posts", async () => {
    const { db, chat } = seed();
    await chat.clear("guild_1");
    db.addRun("r_3", "a_1", new Date(Date.now() + 1000));
    const ack = await chat.postFromRun({ runId: "r_3", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "fresh start" });
    assert.equal(ack, "posted id=1 seq=1");
  });

  test("new_agent_cursor_starts_at_current_seq", async () => {
    const { db, chat } = seed();
    await chat.postUser("guild_1", { content: "already happened" }, OPERATOR);
    db.addAgent("a_3", "guild_1", "latecomer");
    const state = await chat.state("guild_1");
    assert.equal(db.agents.a_3?.group_chat_delivered_through, 1);
    assert.equal(state.pending_agent_count, 2);
  });

  test("recognized_tags_survive_membership_changes", async () => {
    const { db, chat } = seed();
    const message = await chat.postUser("guild_1", { content: "@writer handle this." }, OPERATOR);
    assert.deepEqual(message.tagged, ["writer"]);
    assert.deepEqual(message.tagged_agent_ids, ["a_2"]);
    delete db.agents.a_2;
    db.addAgent("a_3", "guild_1", "writer", { deliveredThrough: 0 });
    const listed = await chat.listMessages("guild_1");
    assert.deepEqual(listed[0]?.tagged, ["writer"]);
    assert.deepEqual(listed[0]?.tagged_agent_ids, ["a_2"]);
    const runner = new FakeRunner();
    chat.bind(runner);
    await chat.wake("guild_1");
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, []);
  });

  test("operator_tags_are_stored_and_observed", async () => {
    const { db, chat } = seed();
    const guild = db.guilds.guild_1 as Record<string, unknown>;
    guild.operators = [{ user_id: "user_ada", name: "ada", role: "admin" }];
    const observed: Array<[string, Record<string, unknown>]> = [];
    chat.observe(async (_guildId, event, data) => {
      observed.push([event, data]);
    });
    db.addRun("r_1", "a_1");
    await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "@ada the digest is ready" });
    const [stored] = await chat.listMessages("guild_1");
    assert.deepEqual(stored?.tagged, ["ada"]);
    assert.deepEqual(stored?.tagged_agent_ids, []);
    assert.deepEqual(stored?.tagged_user_ids, ["user_ada"]);
    const committed = observed.find(([event]) => event === "group.message.committed");
    assert.deepEqual(committed?.[1].tagged_user_ids, ["user_ada"]);
  });

  test("group_post_tool_writes_public_message", async () => {
    const { chat } = seed();
    await chat.postUser("guild_1", { content: "start" }, OPERATOR);
    const ctx = toolFixture({
      run_id: "r_1",
      agent_id: "a_1",
      guild_id: "guild_1",
      sandbox: null,
      secrets: {},
      group_chat: chat,
      agent_name: "researcher",
    });
    const [payload, metadata] = await invokeTool(
      ctx.services, ctx.run, ctx.hooks,
      {
        id: "call_1",
        type: "function",
        function: { name: "group_post", arguments: '{"content":"shared finding"}' },
      },
    );
    assert.equal(payload.content, "posted id=2 seq=2");
    assert.equal(metadata.error, null);
    const listed = await chat.listMessages("guild_1");
    assert.equal(listed[listed.length - 1]?.content, "shared finding");
  });

  test("group_post_tool_returns_waiting_error_at_limit", async () => {
    const { db, chat } = seed(1);
    await chat.postUser("guild_1", { content: "start" }, OPERATOR);
    await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "one" });
    const ctx = toolFixture({
      run_id: "r_2",
      agent_id: "a_2",
      guild_id: "guild_1",
      sandbox: null,
      secrets: {},
      group_chat: chat,
      agent_name: "writer",
    });
    const [payload] = await invokeTool(
      ctx.services, ctx.run, ctx.hooks,
      {
        id: "call_2",
        type: "function",
        function: { name: "group_post", arguments: '{"content":"too many"}' },
      },
    );
    assert.equal(payload.content, limitError(1));
    assert.deepEqual(
      db.messages.map((item) => item.content),
      ["start", "one"],
    );
  });

  test("purge_guild_deletes_the_guild_row", () => {
    const guildsSource = readFileSync(
      path.join(orchestratorRoot(import.meta.url), "src/db/guilds.ts"),
      "utf8",
    );
    const groupChatSource = readFileSync(
      path.join(orchestratorRoot(import.meta.url), "src/db/group-chat.ts"),
      "utf8",
    );
    assert.ok(guildsSource.includes("DELETE FROM guilds"));
    assert.match(groupChatSource, /group_chat_seq/);
    assert.match(groupChatSource, /group_chat_delivered_through/);
  });

  test("purge_agent_deletes_the_agent_row", () => {
    const source = readFileSync(
      path.join(orchestratorRoot(import.meta.url), "src/db/agents.ts"),
      "utf8",
    );
    assert.ok(source.includes("DELETE FROM agents"));
  });

  test("group_message_item_shape", () => {
    const now = new Date();
    const item = groupMessageItem({
      id: 42,
      guild_id: "guild_1",
      seq: 7,
      author_type: "agent",
      author_name: "researcher",
      author_agent_id: "a_1",
      author_user_id: null,
      source_run_id: "r_1",
      reply_to_seq: 3,
      request_id: null,
      answer_to_request_id: null,
      objective_id: null,
      content: "found it",
      tagged_names: ["writer"],
      tagged_agent_ids: ["a_2"],
      tagged_user_ids: [],
      created_at: now.toISOString(),
    });
    assert.equal(item.id, 42);
    assert.equal(item.seq, 7);
    assert.equal(item.reply_to_seq, 3);
    assert.deepEqual(item.tagged, ["writer"]);
    assert.deepEqual(item.tagged_agent_ids, ["a_2"]);
    assert.equal(item.created_at, now.toISOString());
  });

  test("group_chat_user_message_is_slim_wake", () => {
    const [payload, meta] = groupChatUserMessage({
      rows: [
        groupMessageRow(1, { author_type: "user", author_name: "user", author_agent_id: null, content: "Plan the release.", tagged_names: [], tagged_agent_ids: [] }),
        groupMessageRow(2, { author_type: "agent", author_name: "agent1", author_agent_id: "a_1", content: "I found the relevant constraints.", tagged_names: [], tagged_agent_ids: [] }),
      ],
      viewerId: "a_2",
      addressedSeqs: [1],
      wakeSeq: 1,
      recipients: ["agent2", "agent1"],
    });
    assert.equal(payload.role, "user");
    const content = String(payload.content);
    assert.ok(content.startsWith("Group Chat info: "));
    const info = JSON.parse(content.slice("Group Chat info: ".length)) as Record<string, unknown>;
    assert.deepEqual(Object.keys(info), ["addressedMessages", "replyParents", "latestMessage", "youWereTagged"]);
    assert.deepEqual(info.addressedMessages, [{ seq: 1, sentBy: "user", content: "Plan the release.", tagged: [] }]);
    assert.deepEqual(info.replyParents, []);
    // A newer post that asks the agent nothing stays in view as the latest message.
    assert.deepEqual(info.latestMessage, {
      seq: 2,
      sentBy: "agent1",
      content: "I found the relevant constraints.",
      tagged: [],
    });
    assert.equal(info.youWereTagged, false);
    // The run is linked to the message that selected the agent, not to the latest one.
    assert.equal(meta.source, "group_chat");
    assert.equal(meta.group_seq, 1);
    assert.equal(meta.author_name, "user");
    assert.deepEqual(meta.recipients, ["agent1", "agent2"]);
  });

  test("group_chat_history_returns_all_rows_by_default", () => {
    const rows = Array.from({ length: 12 }, (_, index) => chatRow(index + 1, `m${index + 1}`));
    const history = groupChatHistory(rows);
    assert.deepEqual(
      history.map((item) => item.content),
      Array.from({ length: 12 }, (_, index) => `m${index + 1}`),
    );
  });

  test("group_chat_history_keeps_last_n", () => {
    const rows = Array.from({ length: 12 }, (_, index) => chatRow(index + 1, `m${index + 1}`));
    const history = groupChatHistory(rows, { limit: CONTEXT_HISTORY_LIMIT });
    assert.deepEqual(
      history.map((item) => item.content),
      Array.from({ length: 10 }, (_, index) => `m${index + 3}`),
    );
    assert.deepEqual(groupChatHistory(rows, { limit: 0 }), []);
    assert.deepEqual(groupChatHistory(rows.slice(0, 3), { limit: 10 }), [
      { seq: 1, sentBy: "user", content: "m1", tagged: [] },
      { seq: 2, sentBy: "user", content: "m2", tagged: [] },
      { seq: 3, sentBy: "user", content: "m3", tagged: [] },
    ]);
  });

  test("parse_tags_matches_members_and_user", () => {
    const names = new Set(["researcher", "writer", "user"]);
    assert.deepEqual(parseTags("ask @writer and @user", names), ["writer", "user"]);
    assert.deepEqual(parseTags("no tags here", names), []);
    assert.deepEqual(parseTags("email@writer.com @unknown @researcher", names), ["researcher"]);
    assert.deepEqual(parseTags("@writer-extra @writer", names), ["writer"]);
  });

  test("recognized_tags_resolve_agents_and_operators", () => {
    const members = [
      { id: "a_1", name: "researcher" },
      { id: "a_2", name: "writer" },
    ];
    const operators = [
      { user_id: "user_ada", name: "ada", role: "admin" as const },
      { user_id: "user_bo", name: "bo", role: "operator" as const },
    ];
    assert.deepEqual(recognizedTags("@writer draft it, then @ada reviews", members, operators), {
      names: ["writer", "ada"],
      agentIds: ["a_2"],
      userIds: ["user_ada"],
    });
    assert.deepEqual(recognizedTags("@user and @bo, please decide", members, operators), {
      names: ["user", "bo"],
      agentIds: [],
      userIds: ["user_ada", "user_bo"],
    });
    assert.deepEqual(recognizedTags("@cy is not an operator", members, operators).names, []);
  });

  test("history_names_the_person_who_posted", () => {
    const history = groupChatHistory([
      { seq: 1, author_type: "user", author_name: "ada", content: "hi", tagged_names: [] },
      {
        seq: 2,
        author_type: "agent",
        author_name: "writer",
        content: "@ada done",
        tagged_names: ["ada"],
        reply_to_seq: 1,
      },
    ]);
    assert.deepEqual(history, [
      { seq: 1, sentBy: "ada", content: "hi", tagged: [] },
      { seq: 2, sentBy: "writer", content: "@ada done", tagged: ["ada"], replyToSeq: 1 },
    ]);
  });

  test("group_chat_user_message_flags_viewer_tag", () => {
    const [payload, meta] = groupChatUserMessage({
      rows: [
        groupMessageRow(1, { author_type: "user", author_name: "user", author_agent_id: null, content: "@writer please take this.", tagged_names: ["writer"], tagged_agent_ids: ["a_2"] }),
      ],
      viewerId: "a_2",
      addressedSeqs: [1],
      wakeSeq: 1,
    });
    const info = JSON.parse(String(payload.content).slice("Group Chat info: ".length)) as Record<
      string,
      unknown
    >;
    assert.deepEqual((info.addressedMessages as Array<{ tagged: string[] }>)[0]?.tagged, ["writer"]);
    // The latest message is one the input already carries, so it is named by its seq alone.
    assert.deepEqual(info.latestMessage, { seq: 1 });
    assert.equal(info.youWereTagged, true);
    assert.deepEqual(meta.tagged, ["writer"]);
    assert.equal(meta.you_were_tagged, true);
  });

  test("group_chat_user_message_flags_a_tag_of_the_agent_on_any_addressed_message", () => {
    const rows = [
      groupMessageRow(1, { author_type: "user", author_name: "user", author_agent_id: null, content: "@writer please take this.", tagged_names: ["writer"], tagged_agent_ids: ["a_2"] }),
      groupMessageRow(2, { author_type: "user", author_name: "user", author_agent_id: null, content: "And the changelog?", tagged_names: [], tagged_agent_ids: [] }),
      groupMessageRow(3, { author_type: "user", author_name: "user", author_agent_id: null, content: "@writer is out today.", tagged_names: ["writer"], tagged_agent_ids: ["a_9"] }),
    ];
    const infoFor = (addressedSeqs: number[]) => {
      const [payload, meta] = groupChatUserMessage({ rows, viewerId: "a_2", addressedSeqs, wakeSeq: addressedSeqs.at(-1) ?? null });
      return { info: JSON.parse(String(payload.content).slice("Group Chat info: ".length)) as Record<string, unknown>, meta };
    };
    const tagged = infoFor([1, 2]);
    assert.equal(tagged.info.youWereTagged, true);
    assert.equal(tagged.meta.you_were_tagged, true);
    // A tag on a message the agent was not addressed with does not count.
    const untagged = infoFor([2]);
    assert.equal(untagged.info.youWereTagged, false);
    assert.equal(untagged.meta.you_were_tagged, false);
    // The tag is the agent's stored id: a namesake's tag is not this agent's.
    assert.equal(infoFor([3]).info.youWereTagged, false);
  });

  test("group_chat_user_message_gives_each_addressed_message_and_reply_parent_once_in_sequence_order", () => {
    const user = { author_type: "user" as const, author_name: "user", author_agent_id: null };
    const rows = [
      groupMessageRow(1, { ...user, content: "Parent A." }),
      groupMessageRow(2, { ...user, content: "Parent B." }),
      groupMessageRow(3, { ...user, content: "First reply to A.", reply_to_seq: 1 }),
      groupMessageRow(4, { ...user, content: "Second reply to A.", reply_to_seq: 1 }),
      groupMessageRow(5, { ...user, content: "Reply to B.", reply_to_seq: 2 }),
      groupMessageRow(6, { ...user, content: "Reply to an addressed reply.", reply_to_seq: 3 }),
    ];
    const [payload, meta] = groupChatUserMessage({ rows, viewerId: "a_2", addressedSeqs: [6, 3, 4, 5], wakeSeq: 5 });
    const info = JSON.parse(String(payload.content).slice("Group Chat info: ".length)) as {
      addressedMessages: Array<{ seq: number }>;
      replyParents: Array<{ seq: number }>;
      latestMessage: unknown;
    };
    assert.deepEqual(info.addressedMessages.map((item) => item.seq), [3, 4, 5, 6]);
    // Replies sharing a parent bring it once; a parent that is itself addressed is not repeated.
    assert.deepEqual(info.replyParents.map((item) => item.seq), [1, 2]);
    assert.deepEqual(info.latestMessage, { seq: 6 });
    assert.equal(meta.group_seq, 5);
    assert.equal(meta.reply_to_seq, 2);
  });

  test("dispatcher_runs_each_pending_agent_in_order", async () => {
    const { db, chat } = seed();
    const runner = new FakeRunner();
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "Plan the release." }, OPERATOR);
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [
      ["a_1", 1],
      ["a_2", 1],
    ]);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 1);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 1);
    const state = await chat.state("guild_1");
    assert.equal(state.pending_agent_count, 0);
    assert.equal(state.dispatching, false);
  });

  test("a tag followed by the agent's post from a routine on another instance is delivered once, and the cursor moves once", async () => {
    const { db, chat } = seed();
    const runner = new FakeRunner();
    // Another instance of the researcher is running a routine: the delivery waits for it.
    runner.busy.add("a_1");
    const advances: Array<[string, number]> = [];
    const advance = db.advanceGroupCursor.bind(db);
    db.advanceGroupCursor = async (agentId: string, seq: number) => {
      advances.push([agentId, seq]);
      return advance(agentId, seq);
    };
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "@researcher check the release notes" }, OPERATOR);
    await sleep(50);
    assert.deepEqual(runner.deliveries, []);
    // The routine run posts before the tag was delivered.
    assert.equal(await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "Nightly digest ready." }), "posted id=2 seq=2");
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 0);
    runner.busy.clear();
    runner.release();
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [["a_1", 2]]);
    assert.deepEqual(runner.addressed, [[1]]);
    assert.deepEqual(advances.filter(([agentId]) => agentId === "a_1"), [["a_1", 2]]);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 2);
  });

  test("dispatcher_skips_busy_agent_for_idle_peer", async () => {
    const { db, chat } = seed();
    const runner = new FakeRunner();
    runner.busy.add("a_1");
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "Plan the release." }, OPERATOR);
    await sleep(50);
    assert.deepEqual(runner.deliveries, [["a_2", 1]]);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 0);
    runner.busy.clear();
    runner.release();
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [
      ["a_2", 1],
      ["a_1", 1],
    ]);
  });

  test("a delivery that finds its agent disabled is put off without waiting for a lock, and made once the agent is enabled", async () => {
    const { db, chat } = seed();
    const runner = new FakeRunner();
    // The blocking issue lands after the dispatcher listed the agent as pending.
    runner.disabled.set("a_1", () => db.disabledAgents.add("a_1"));
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "Plan the release." }, OPERATOR);
    await waitDispatch(chat);
    assert.equal(chat.isDispatching("guild_1"), false, "no lock release was needed to end the dispatch");
    assert.deepEqual(runner.deliveries, [["a_2", 1]]);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 0, "its cursor stays");
    assert.deepEqual(db.guilds.guild_1?.group_chat_errors, [], "no failure is recorded");

    runner.disabled.clear();
    db.disabledAgents.clear();
    await chat.wake("guild_1");
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [
      ["a_2", 1],
      ["a_1", 1],
    ]);
  });

  test("message_during_delivery_leaves_agent_pending", async () => {
    const { db, chat } = seed();
    const runner = new FakeRunner();
    runner.gate = new AsyncEvent();
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "first" }, OPERATOR);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (chat.isDispatching("guild_1")) {
        break;
      }
      await sleep(10);
    }
    await chat.postUser("guild_1", { content: "second" }, OPERATOR);
    runner.gate.set();
    await waitDispatch(chat);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 2);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 2);
    assert.equal(Math.max(...runner.deliveries.map((item) => item[1])), 2);
    assert.ok(runner.deliveries.length >= 2);
  });

  test("invalid_agent_does_not_block_peers", async () => {
    const { db, chat } = seed();
    const runner = new FakeRunner();
    runner.fail_agents.add("a_1");
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "Plan the release." }, OPERATOR);
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [["a_2", 1]]);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 1);
    const errors = db.guilds.guild_1?.group_chat_errors as Array<Record<string, unknown>>;
    assert.equal(errors[errors.length - 1]?.agent_id, "a_1");
    const state = await chat.state("guild_1");
    assert.equal(state.pending_agent_count, 0);
  });

  test("untagged_agent_post_does_not_wake_peers", async () => {
    const { db, chat } = seed();
    const runner = new FakeRunner();
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "Plan the release." }, OPERATOR);
    await waitDispatch(chat);
    runner.deliveries = [];
    await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "Status only, no tag." });
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, []);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 2);
  });

  test("earlier_user_post_still_wakes_peer_after_untagged_agent_post", async () => {
    const { db, chat } = seed();
    await chat.postUser("guild_1", { content: "Plan the release." }, OPERATOR);
    await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "Status only, no tag." });
    const runner = new FakeRunner();
    chat.bind(runner);
    await chat.wake("guild_1");
    await waitDispatch(chat);
    // The author's post does not mark the user's post read: a direct run posted it, and no
    // delivery gave it the user's post, so both agents get one.
    assert.deepEqual(runner.deliveries, [["a_1", 2], ["a_2", 2]]);
    assert.deepEqual(runner.addressed, [[1], [1]]);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 2);
  });

  test("tagged_agent_post_wakes_only_tagged_peer", async () => {
    const { db, chat } = seed();
    const runner = new FakeRunner();
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "Plan the release." }, OPERATOR);
    await waitDispatch(chat);
    runner.deliveries = [];
    await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "@writer please check this." });
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [["a_2", 2]]);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 2);
  });

  test("user_tag_targets_one_agent", async () => {
    const { db, chat } = seed();
    const runner = new FakeRunner();
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "@writer handle this." }, OPERATOR);
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [["a_2", 1]]);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 1);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 1);
  });

  test("agent_user_tag_does_not_wake_peers", async () => {
    const { db, chat } = seed();
    const runner = new FakeRunner();
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "Plan the release." }, OPERATOR);
    await waitDispatch(chat);
    runner.deliveries = [];
    await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "Done @user" });
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, []);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 2);
  });

  test("typesafe_untagged_user_wakes_only_selected_agent", async () => {
    const { db, chat } = seedWithRouter(choiceEvaluate("writer"));
    const runner = new FakeRunner();
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "Write the release note." }, OPERATOR);
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [["a_2", 1]]);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 1);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 1);
    const state = await chat.state("guild_1");
    assert.deepEqual(state.last_recipient_decision, {
      through_seq: 1,
      decisions: [
        {
          seq: 1,
          recipient_ids: ["a_2"],
          source: "typesafe",
          names: ["writer"],
          choice: "writer",
          confidence: 0.9,
          probabilities: { writer: 0.9 },
          model: "jev-latest",
        },
      ],
    });
    assert.deepEqual(runner.handed[0]?.recipients, { wake_seq: 1, decisions: state.last_recipient_decision?.decisions });
  });

  test("typesafe_keeps_explicit_tags_when_model_picks_nobody", async () => {
    const { db, chat } = seedWithRouter(choiceEvaluate("none"));
    const runner = new FakeRunner();
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "@writer handle this." }, OPERATOR);
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [["a_2", 1]]);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 1);
  });

  test("typesafe_low_confidence_falls_back_to_tag_rules", async () => {
    const { db, chat } = seedWithRouter(choiceEvaluate("writer", { confidence: 0.3 }));
    const runner = new FakeRunner();
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "Hmm, what do we do next?" }, OPERATOR);
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [
      ["a_1", 1],
      ["a_2", 1],
    ]);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 1);
    const [decision] = (await chat.state("guild_1")).last_recipient_decision?.decisions ?? [];
    assert.equal(decision?.source, "low_confidence");
    assert.equal(decision?.choice, "writer");
    assert.deepEqual(decision?.recipient_ids, ["a_1", "a_2"]);
  });

  test("an agent's post that tags no peer wakes nobody and is put to no Choice", async () => {
    const seen: string[][] = [];
    const { db, chat } = seedWithRouter(
      choiceEvaluate("writer", { onCriteria: (names) => seen.push(names) }),
    );
    const runner = new FakeRunner();
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "Plan the release." }, OPERATOR);
    await waitDispatch(chat);
    runner.deliveries = [];
    seen.length = 0;
    await chat.postFromRun({ runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "researcher", content: "Sources gathered, draft next." });
    await waitDispatch(chat);
    assert.deepEqual(seen, []);
    assert.deepEqual(runner.deliveries, []);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 2);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 2);
    // The skipped post keeps a decision that selects nobody.
    assert.deepEqual((await chat.state("guild_1")).last_recipient_decision, {
      through_seq: 2,
      decisions: [{ seq: 2, recipient_ids: [], source: "tags", names: [] }],
    });
  });

  test("a failing Choice sends its own post to everyone and leaves a tagged post to its tag", async () => {
    let calls = 0;
    const { db, chat } = seedWithRouter(
      createGroupRouter({
        client: createTypeSafeClient({
          evaluate: async () => {
            calls += 1;
            throw new Error("TypeSafe HTTP 503");
          },
        }),
      }),
    );
    const runner = new FakeRunner();
    runner.busy = new Set(["a_1", "a_2"]);
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "@writer handle this." }, OPERATOR);
    await chat.postUser("guild_1", { content: "What do we do next?" }, OPERATOR);
    await sleep(50);
    runner.busy.clear();
    runner.release();
    await waitDispatch(chat);
    // The tagged writer goes first; the researcher, picked without a tag, runs after it.
    assert.deepEqual(runner.deliveries, [
      ["a_2", 2],
      ["a_1", 2],
    ]);
    assert.deepEqual(runner.addressed, [[1, 2], [2]]);
    assert.equal(calls, 1, "one Choice for the untagged post, none for the tagged one");
    const writer = runner.handed.find((delivery) => delivery.agentId === "a_2")?.recipients;
    assert.equal(writer?.wake_seq, 1, "the run is linked to the message that tags its agent");
    assert.deepEqual(writer?.decisions.map((item) => [item.seq, item.source, item.recipient_ids]), [
      [1, "tags", ["a_2"]],
      [2, "fallback", ["a_1", "a_2"]],
    ]);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 2);
  });

  /** A router whose Choice answers each post by its text, and records the post and context it was asked about. */
  function scriptedRouter(choose: (latest: string) => string | Error, asked: Array<{ latest: number; context: number[] }> = []) {
    let inFlight = 0;
    const stats = { calls: 0, peak: 0 };
    const router = createGroupRouter({
      client: createTypeSafeClient({
        evaluate: async ({ state }) => {
          const typed = state as { latest: { seq: number; content: string }; context: Array<{ seq: number }> };
          asked.push({ latest: typed.latest.seq, context: typed.context.map((row) => row.seq) });
          stats.calls += 1;
          inFlight += 1;
          stats.peak = Math.max(stats.peak, inFlight);
          await sleep(5);
          inFlight -= 1;
          const choice = choose(typed.latest.content);
          if (choice instanceof Error) {
            throw choice;
          }
          return {
            model: "jev-latest",
            answers: { recipient: { type: "choice" as const, choice, probabilities: { [choice]: 0.9 }, confidence: 0.9 } },
          };
        },
      }),
    });
    return { router, asked, stats };
  }

  test("each operator post is routed on its own: two questions reach two agents, and a later update for nobody hides neither", async () => {
    const { router, asked } = scriptedRouter((latest) =>
      latest.includes("research") ? "researcher" : latest.includes("draft") ? "writer" : "none",
    );
    const { db, chat } = seedWithRouter(router);
    const runner = new FakeRunner();
    runner.busy = new Set(["a_1", "a_2"]);
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "Please research the competitors." }, OPERATOR);
    await chat.postUser("guild_1", { content: "Please draft the announcement." }, OPERATOR);
    await chat.postUser("guild_1", { content: "FYI the launch moved to Friday." }, OPERATOR);
    await sleep(80);
    assert.deepEqual(runner.deliveries, []);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 0, "a selected agent waiting for an instance keeps its cursor");
    runner.busy.clear();
    runner.release();
    await waitDispatch(chat);
    // An agent picked without a tag runs alone, the older question first.
    assert.deepEqual(runner.deliveries, [["a_1", 3], ["a_2", 3]]);
    assert.deepEqual(runner.addressed, [[1], [2]]);
    // Each post is the Choice's `latest`, with only rows before it as context.
    assert.deepEqual(asked.sort((left, right) => left.latest - right.latest), [
      { latest: 1, context: [] },
      { latest: 2, context: [1] },
      { latest: 3, context: [1, 2] },
    ]);
    assert.deepEqual(runner.handed.map((delivery) => delivery.recipients?.wake_seq), [1, 2]);
    assert.deepEqual(
      runner.handed[0]?.recipients?.decisions.map((item) => [item.seq, item.choice, item.recipient_ids]),
      [[1, "researcher", ["a_1"]]],
    );
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 3);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 3);
  });

  test("a post selected for nobody keeps a decision with no recipient and moves every agent past it", async () => {
    const { router } = scriptedRouter(() => "none");
    const { db, chat } = seedWithRouter(router);
    const runner = new FakeRunner();
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "FYI the launch moved to Friday." }, OPERATOR);
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, []);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 1);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 1);
    const routed = (await chat.state("guild_1")).last_recipient_decision;
    assert.equal(routed?.through_seq, 1);
    assert.deepEqual(routed?.decisions.map((item) => [item.seq, item.source, item.choice, item.recipient_ids, item.names]), [
      [1, "typesafe", "none", [], []],
    ]);
  });

  test("a selection is decided once and kept while its agent waits, as new posts arrive and the roster changes", async () => {
    const { router, stats } = scriptedRouter((latest) => (latest.includes("draft") ? "writer" : "none"));
    const { db, chat } = seedWithRouter(router);
    const runner = new FakeRunner();
    runner.busy = new Set(["a_2"]);
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "Please draft the announcement." }, OPERATOR);
    await sleep(40);
    assert.equal(stats.calls, 1);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 1, "the agent the post did not select moves past it");
    // A member that joins later starts at the current sequence and is offered nothing earlier.
    db.addAgent("a_3", "guild_1", "editor");
    await chat.postUser("guild_1", { content: "FYI the launch moved to Friday." }, OPERATOR);
    await sleep(40);
    assert.equal(stats.calls, 2, "the waiting post is not put to the Choice again");
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 0);
    assert.equal(chat.routing.kept("guild_1"), 2, "both posts are kept while the waiting agent is behind them");
    runner.busy.clear();
    runner.release();
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [["a_2", 2]]);
    assert.deepEqual(runner.addressed, [[1]]);
    assert.equal(stats.calls, 2);
    // Every agent the posts were offered to is past them: nothing is kept.
    assert.equal(chat.routing.kept("guild_1"), 0);
  });

  test("a pass starts at most four Choices, two at a time, and the next pass continues past them", async () => {
    const { router, stats } = scriptedRouter((latest) => (latest.includes("draft") ? "writer" : "none"));
    const { db, chat } = seedWithRouter(router);
    const through: number[] = [];
    const advance = db.advanceGroupCursor.bind(db);
    db.advanceGroupCursor = async (agentId: string, seq: number) => {
      if (agentId === "a_1") through.push(seq);
      return advance(agentId, seq);
    };
    const runner = new FakeRunner();
    for (let index = 1; index <= 5; index += 1) {
      await chat.postUser("guild_1", { content: index === 5 ? "Please draft question 5." : `Note ${index}.` }, OPERATOR);
    }
    chat.bind(runner);
    await chat.wake("guild_1");
    await waitDispatch(chat);
    assert.equal(stats.calls, 5, "one Choice per post, however many agents are behind");
    assert.equal(stats.peak, 2);
    // The first pass ends just before the fifth post, and the agent no post selects moves that far.
    assert.deepEqual(through, [4, 5]);
    assert.deepEqual(runner.deliveries, [["a_2", 5]]);
    assert.deepEqual(runner.addressed, [[5]]);
  });

  test("a selection is released on each way its agent's cursor passes the message, and on clear", async () => {
    const selections = (chat: GroupChat) => chat.routing.kept("guild_1");
    const outcomes: Array<[string, (runner: FakeRunner) => void]> = [
      ["completion", () => undefined],
      ["failure", (runner) => runner.fail_agents.add("a_2")],
    ];
    for (const [outcome, arrange] of outcomes) {
      const { router } = scriptedRouter(() => "writer");
      const { db, chat } = seedWithRouter(router);
      const runner = new FakeRunner();
      arrange(runner);
      chat.bind(runner);
      await chat.postUser("guild_1", { content: "Please draft the announcement." }, OPERATOR);
      await waitDispatch(chat);
      assert.equal(db.agents.a_2?.group_chat_delivered_through, 1, outcome);
      assert.equal(selections(chat), 0, outcome);
    }
    const { router } = scriptedRouter(() => "writer");
    const { chat } = seedWithRouter(router);
    const runner = new FakeRunner();
    runner.busy = new Set(["a_2"]);
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "Please draft the announcement." }, OPERATOR);
    await sleep(40);
    assert.equal(selections(chat), 1);
    const cleared = await chat.clear("guild_1");
    assert.equal(cleared.last_recipient_decision, null);
    assert.equal(selections(chat), 0);
    runner.release();
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, []);
  });

  test("a failed delivery records the messages it was addressed with", async () => {
    const { db, chat } = seed();
    const runner = new FakeRunner();
    runner.fail_agents.add("a_2");
    runner.busy = new Set(["a_2"]);
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "@writer first question." }, OPERATOR);
    await chat.postUser("guild_1", { content: "@researcher unrelated." }, OPERATOR);
    await chat.postUser("guild_1", { content: "@writer second question." }, OPERATOR);
    await sleep(40);
    runner.busy.clear();
    runner.release();
    await waitDispatch(chat);
    const errors = db.guilds.guild_1?.group_chat_errors as Array<Record<string, unknown>>;
    assert.deepEqual(errors.map((entry) => [entry.agent_id, entry.seqs]), [["a_2", [1, 3]]]);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 3);
  });

  test("tagged_agent_starts_while_another_group_run_is_under_way", async () => {
    const { chat } = seed();
    const runner = new FakeRunner();
    runner.gates.set("a_1", new AsyncEvent());
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "@researcher dig into this." }, OPERATOR);
    await waitStarted(runner, 1);
    await chat.postUser("guild_1", { content: "@writer draft the intro." }, OPERATOR);
    await waitStarted(runner, 2);
    assert.deepEqual(runner.started, ["a_1", "a_2"]);
    const state = await chat.state("guild_1");
    assert.deepEqual(state.active_agents, [{ id: "a_1", name: "researcher", run_id: runner.runIds.get("a_1") }]);
    runner.gates.get("a_1")?.set();
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [
      ["a_2", 2],
      ["a_1", 1],
    ]);
  });

  test("untagged_fanout_runs_one_agent_at_a_time", async () => {
    const { chat } = seed();
    const runner = new FakeRunner();
    runner.gates.set("a_1", new AsyncEvent());
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "Plan the release." }, OPERATOR);
    await waitStarted(runner, 1);
    await sleep(30);
    assert.deepEqual(runner.started, ["a_1"]);
    runner.gates.get("a_1")?.set();
    await waitDispatch(chat);
    assert.deepEqual(runner.started, ["a_1", "a_2"]);
  });

  test("untagged_pick_waits_for_a_tagged_run", async () => {
    const { chat } = seed();
    const runner = new FakeRunner();
    runner.gates.set("a_1", new AsyncEvent());
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "@researcher dig into this." }, OPERATOR);
    await waitStarted(runner, 1);
    await chat.postUser("guild_1", { content: "Anyone free?" }, OPERATOR);
    await sleep(30);
    assert.deepEqual(runner.started, ["a_1"]);
    runner.gates.get("a_1")?.set();
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [
      ["a_1", 1],
      ["a_1", 2],
      ["a_2", 2],
    ]);
  });

  test("message_to_an_agent_in_a_run_waits_for_its_next_run", async () => {
    const { db, chat } = seed();
    const runner = new FakeRunner();
    runner.gates.set("a_1", new AsyncEvent());
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "@researcher dig into this." }, OPERATOR);
    await waitStarted(runner, 1);
    await chat.postUser("guild_1", { content: "@researcher also check the dates." }, OPERATOR);
    await sleep(30);
    assert.deepEqual(runner.started, ["a_1"]);
    runner.gates.get("a_1")?.set();
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [
      ["a_1", 1],
      ["a_1", 2],
    ]);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 2);
  });

  test("interrupting_post_cancels_the_tagged_run_and_runs_it_again", async () => {
    const { chat } = seed();
    const runner = new FakeRunner();
    runner.gates.set("a_1", new AsyncEvent());
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "@researcher dig into this." }, OPERATOR);
    await waitStarted(runner, 1);
    await chat.postUserInterruption("guild_1", { content: "@researcher stop, use the new brief." }, OPERATOR);
    await waitDispatch(chat);
    assert.deepEqual(runner.cancelled, ["a_1"]);
    assert.deepEqual(runner.deliveries.at(-1), ["a_1", 2]);
  });

  test("interrupt_cancels_the_run_id_each_delivery_published_and_untagged_cancels_every_delivery", async () => {
    const { chat } = seed();
    const runner = new FakeRunner();
    const cancelledRuns: string[] = [];
    const cancel = runner.cancelRun.bind(runner);
    runner.cancelRun = async (runId: string) => {
      cancelledRuns.push(runId);
      await cancel(runId);
    };
    runner.gates.set("a_1", new AsyncEvent());
    runner.gates.set("a_2", new AsyncEvent());
    chat.bind(runner);
    const queue = chat.subscribe("guild_1");
    await chat.postUser("guild_1", { content: "@researcher @writer dig into this." }, OPERATOR);
    await waitStarted(runner, 2);
    const started: Record<string, string> = {};
    while (!queue.empty()) {
      const [name, data] = await queue.get();
      if (name === "group.delivery.started") started[String(data.agent_id)] = String(data.run_id);
    }
    assert.deepEqual(started, Object.fromEntries(runner.runIds), "each delivery publishes the run id it runs under");
    assert.notEqual(started.a_1, started.a_2);
    await chat.postUserInterruption("guild_1", { content: "stop, both of you." }, OPERATOR);
    await waitDispatch(chat);
    assert.deepEqual(new Set(cancelledRuns), new Set([started.a_1, started.a_2]));
  });

  test("post_without_interrupt_cancels_nothing", async () => {
    const { chat } = seed();
    const runner = new FakeRunner();
    runner.gates.set("a_1", new AsyncEvent());
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "@researcher dig into this." }, OPERATOR);
    await waitStarted(runner, 1);
    await chat.postUser("guild_1", { content: "@researcher one more thing." }, OPERATOR);
    runner.gates.get("a_1")?.set();
    await waitDispatch(chat);
    assert.deepEqual(runner.cancelled, []);
  });

  test("with_active_cursors_counts_a_run_snapshot_as_seen", () => {
    const pending = [
      { id: "a_1", name: "researcher", group_chat_delivered_through: 0 },
      { id: "a_2", name: "writer", group_chat_delivered_through: 0 },
    ];
    const active = new Map([["a_1", activeDelivery("a_1", 2)]]);
    assert.deepEqual(withActiveCursors(pending, active, 2), [pending[1]]);
    assert.deepEqual(withActiveCursors(pending, active, 3), [
      { id: "a_1", name: "researcher", group_chat_delivered_through: 2 },
      pending[1],
    ]);
  });

  test("deliveries_to_start_starts_every_free_tagged_agent", () => {
    const actionable = [
      { id: "a_1", name: "researcher" },
      { id: "a_2", name: "writer" },
    ];
    const plan = deliveriesToStart({
      actionable,
      tagged: new Set(["researcher", "writer"]),
      active: new Map([["a_3", activeDelivery("a_3", 1)]]),
      available: new Set(["a_1", "a_2"]),
    });
    assert.deepEqual(
      plan.start.map((agent) => agent.id),
      ["a_1", "a_2"],
    );
    assert.equal(plan.waitsForRelease, false);
  });

  test("deliveries_to_start_runs_an_untagged_agent_alone", () => {
    const actionable = [
      { id: "a_1", name: "researcher" },
      { id: "a_2", name: "writer" },
    ];
    const free = deliveriesToStart({
      actionable,
      tagged: new Set(),
      active: new Map(),
      available: new Set(["a_1", "a_2"]),
    });
    assert.deepEqual(
      free.start.map((agent) => agent.id),
      ["a_1"],
    );
    const underWay = deliveriesToStart({
      actionable,
      tagged: new Set(),
      active: new Map([["a_3", activeDelivery("a_3", 1)]]),
      available: new Set(["a_1", "a_2"]),
    });
    assert.deepEqual(underWay.start, []);
    const besideTagged = deliveriesToStart({
      actionable,
      tagged: new Set(["writer"]),
      active: new Map(),
      available: new Set(["a_1", "a_2"]),
    });
    assert.deepEqual(
      besideTagged.start.map((agent) => agent.id),
      ["a_2"],
    );
  });

  test("deliveries_to_start_waits_for_a_busy_agent", () => {
    const plan = deliveriesToStart({
      actionable: [{ id: "a_1", name: "researcher" }],
      tagged: new Set(["researcher"]),
      active: new Map(),
      available: new Set(),
    });
    assert.deepEqual(plan.start, []);
    assert.equal(plan.waitsForRelease, true);
    const inRun = deliveriesToStart({
      actionable: [{ id: "a_1", name: "researcher" }],
      tagged: new Set(["researcher"]),
      active: new Map([["a_1", activeDelivery("a_1", 1)]]),
      available: new Set(),
    });
    assert.equal(inRun.waitsForRelease, false);
  });

  test("interrupt_targets_tagged_runs_or_every_run", () => {
    assert.deepEqual(interruptTargets(["a_1", "a_2"], ["a_2", "a_3"]), ["a_2"]);
    assert.deepEqual(interruptTargets(["a_1", "a_2"], []), ["a_1", "a_2"]);
  });

  test("untagged_reply_to_an_agent_post_wakes_only_that_agent_and_explicit_tags_override", async () => {
    const { db, chat } = seed();
    db.addRun("r_1", "a_1");
    db.addRun("r_2", "a_2");
    await chat.postFromRun({ runId: "r_2", agentId: "a_2", guildId: "guild_1", agentName: "writer", content: "Draft ready." });
    db.agents.a_1!.group_chat_delivered_through = 1;
    db.agents.a_2!.group_chat_delivered_through = 1;
    const runner = new FakeRunner();
    chat.bind(runner);
    const reply = await chat.postUser("guild_1", { content: "Ship it.", replyToSeq: 1 }, OPERATOR);
    assert.equal(reply.reply_to_seq, 1);
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [["a_2", 2]]);
    assert.equal(db.agents.a_1?.group_chat_delivered_through, 2);

    runner.deliveries = [];
    await chat.postUser("guild_1", { content: "@researcher verify the sources.", replyToSeq: 1 }, OPERATOR);
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries, [["a_1", 3]]);
    assert.equal(db.agents.a_2?.group_chat_delivered_through, 3);
  });

  test("reply_to_missing_message_refuses_with_422", async () => {
    const { chat } = seed();
    await assert.rejects(
      () => chat.postUser("guild_1", { content: "Late reply", replyToSeq: 99 }, OPERATOR),
      (error: unknown) =>
        error instanceof GroupChatError &&
        error.status === 422 &&
        error.detail === "message 99 not found in this guild",
    );
  });

  test("interrupting_untagged_reply_to_agent_post_cancels_only_that_agent", async () => {
    const { db, chat } = seed();
    db.addRun("r_2", "a_2");
    await chat.postFromRun({ runId: "r_2", agentId: "a_2", guildId: "guild_1", agentName: "writer", content: "Working on v1." });
    db.agents.a_1!.group_chat_delivered_through = 1;
    db.agents.a_2!.group_chat_delivered_through = 1;
    const runner = new FakeRunner();
    runner.gates.set("a_1", new AsyncEvent());
    runner.gates.set("a_2", new AsyncEvent());
    chat.bind(runner);
    await chat.postUser("guild_1", { content: "@researcher @writer start" }, OPERATOR);
    await waitStarted(runner, 2);
    await chat.postUserInterruption("guild_1", { content: "Change direction.", replyToSeq: 1 }, OPERATOR);
    assert.deepEqual(runner.cancelled, ["a_2"]);
    runner.gates.delete("a_2");
    runner.gates.get("a_1")?.set();
    await waitDispatch(chat);
    assert.deepEqual(runner.deliveries.at(-1), ["a_2", 3]);
  });

  test("an addressed reply brings its parent from outside the window, and history shows neither", () => {
    const rows = Array.from({ length: 50 }, (_, index) =>
      groupMessageRow(index + 1, {
        content: `m${index + 1}`,
        ...(index + 1 === 49 ? { reply_to_seq: 5 } : {}),
        ...(index + 1 === 50
          ? { author_type: "agent", author_name: "researcher", author_agent_id: "a_1" }
          : {}),
      }),
    );
    const [payload, meta] = groupChatUserMessage({ rows, viewerId: "a_2", addressedSeqs: [49], wakeSeq: 49 });
    const info = JSON.parse(String(payload.content).slice("Group Chat info: ".length)) as {
      addressedMessages: Array<{ seq: number }>;
      replyParents: unknown[];
      latestMessage: { seq: number; content?: string };
    };
    assert.deepEqual(info.addressedMessages.map((item) => item.seq), [49]);
    assert.deepEqual(info.replyParents, [{ seq: 5, sentBy: "user", content: "m5", tagged: [] }]);
    assert.equal(info.latestMessage.content, "m50");
    assert.equal(meta.group_seq, 49);
    assert.equal(meta.reply_to_seq, 5);

    // History is the context the input does not already carry: no addressed row, parent or latest row.
    const candidates = historyCandidateRows(rows, [49]);
    assert.deepEqual(
      candidates.slice(0, 5).map((row) => row.seq),
      [3, 4, 6, 7, 9],
    );
    assert.equal(candidates.some((row) => [5, 49, 50].includes(row.seq)), false);
    const fallback = defaultHistoryRows(rows, [49], CONTEXT_HISTORY_LIMIT);
    assert.deepEqual(
      fallback.map((row) => row.seq),
      [3, 4, 6, 7, 43, 44, 45, 46, 47, 48],
    );
    // A run no message was addressed to keeps the latest row and the context of what it replies to.
    assert.deepEqual(
      defaultHistoryRows(rows.slice(0, 49), undefined, CONTEXT_HISTORY_LIMIT).map((row) => row.seq),
      [3, 4, 5, 6, 7, 45, 46, 47, 48, 49],
    );
  });
});

describe("wake seq", () => {
  test("a run is linked to the latest message that names its agent", () => {
    assert.equal(wakeSeq([{ seq: 1, direct: true }, { seq: 2, direct: true }, { seq: 3, direct: false }]), 2);
  });

  test("without one, it is linked to the latest message the routing selected its agent for", () => {
    assert.equal(wakeSeq([{ seq: 1, direct: false }, { seq: 4, direct: false }]), 4);
  });

  test("a run addressed with no message is linked to none", () => {
    assert.equal(wakeSeq([]), null);
  });
});

test("a_slow_guild_subscriber_is_closed_not_silenced", async () => {
  const { chat } = seed();
  const { app, opened } = sseApp(
    () => chat.subscribe("guild_1"),
    (queue) => chat.unsubscribe("guild_1", queue),
  );
  const { body, queue } = await overflowStream(app, opened, () =>
    Array.from({ length: 8192 }, () =>
      chat.publish("guild_1", "guild.issues.changed", { action: "reported" }),
    ),
  );
  assert.equal(queue.dropped, true);
  assert.ok(body.startsWith(": connected\n\n"), body.slice(0, 40));
  assert.equal(chat._subs.has("guild_1"), false);
  await app.close();
});
