import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { CONTEXT_HISTORY_LIMIT } from "../../src/groupchat/history.js";
import { generationLive } from "../../src/generation/completion.js";
import { ConflictError, RunRequestError } from "../../src/generation/errors.js";
import { NotesStore } from "../../src/notes/store.js";
import { schemasFor, withRemainingToolCalls } from "../../src/toolbox/index.js";
import { createTypeSafeClient } from "../../src/typesafe/client.js";
import { createGroupRouter } from "../../src/typesafe/group.js";
import { tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import {
  AGENT_CONFIG,
  agentRow,
  FakeDB,
  FakeSandboxes,
  fakeStream,
  makeLoop,
  parsedState,
  seededLoop,
} from "../helpers/generation.js";
import { limitedPolicy } from "../helpers/policy.js";
import { noteRowAt } from "../helpers/artifacts.js";
import { restoreBindings } from "../helpers/generation-suite.js";

const live = generationLive;

after(restoreBindings);

describe("generation runs", { concurrency: 1 }, () => {
  test("note_write_enters_history", async () => {
    restoreBindings();
    const tmp = tempDir("guilds-gen-");
    const root = path.join(tmp, "notes");
    mkdirSync(root);
    const notes = new NotesStore(root, templatesRoot());
    await notes.createGuild("acme", "research");
    await notes.createAgent("acme", "research", "researcher");
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      tools: schemasFor(["note_write"]),
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    const calls = [
      {
        id: "call_1",
        type: "function" as const,
        function: {
          name: "note_write",
          arguments: '{"level":"agent","key":"slice5.md","content":"from-chat\\n"}',
        },
      },
    ];
    const artifacts = {
      async writeNote(actor: { orgId: string; agentId: string | null }, args: { key: string; content: string }) {
        const href = `org/${actor.orgId}/agents/${actor.agentId}/${args.key}`;
        return { href, row: noteRowAt(href, args.content) };
      },
      async guildsToAnnounce() {
        return [];
      },
    };
    const loop = makeLoop(db, notes, path.join(tmp, "workspaces"), new FakeSandboxes(), {
      artifacts: artifacts as never,
    });
    live.streamCompletion = fakeStream(db, calls);
    await loop.generator.generate("r_1", 1);
    const toolPayloads = db.messages
      .filter((row) => (row.payload as Record<string, unknown>).role === "tool")
      .map((row) => row.payload as Record<string, unknown>);
    assert.deepEqual(
      toolPayloads.map((item) => item.content),
      [withRemainingToolCalls("org/org_1/agents/a_1/slice5.md", 49)],
    );
    assert.equal(db.llm_histories[1]?.at(-1), toolPayloads[0]);
    assert.deepEqual(db.run.errors, []);
    restoreBindings();
  });

  test("create_run_without_message_stores_task_as_system_and_stays_idle", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const result = await loop.runs.createRun("a_1", null);
    assert.ok(db.create_args);
    const system = String(db.create_args.system_content);
    assert.ok(system.includes("You are an agent in a work guild"));
    assert.ok(system.includes("You are researcher. Your id is a_1."));
    const state = parsedState(system);
    assert.match(String(state.utc_now), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.match(
      String(state.utc_date),
      /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), \d{1,2} (January|February|March|April|May|June|July|August|September|October|November|December) \d{4}$/,
    );
    assert.equal(state.max_tool_calls, 50);
    assert.deepEqual((state.group as { members: unknown }).members, [{ name: "researcher" }]);
    assert.deepEqual((state.group as { history: unknown }).history, []);
    assert.deepEqual(state.collections, []);
    assert.ok(!("shared" in state));
    assert.ok(!("notes" in state));
    assert.ok(!("database" in state));
    assert.deepEqual(state.scripts, []);
    assert.deepEqual(state.environment, []);
    assert.ok(!("database" in state));
    assert.ok(String(db.create_args.task_content).includes("Assist the user and collaborate with the guild members."));
    assert.equal(db.create_args.user_content, null);
    const snapshot = db.run?.config_snapshot as Record<string, unknown>;
    assert.equal(snapshot.browser, false);
    assert.equal(snapshot.database, false);
    assert.equal(snapshot.max_tool_calls, 50);
    assert.equal(snapshot.max_input_tokens, 100000);
    assert.equal(snapshot.max_wake_ups, 10);
    assert.equal(snapshot.keep_tool_result_generations, 1);
    assert.equal(snapshot.projection_policy_version, 1);
    assert.deepEqual(snapshot.mcp, []);
    assert.ok(system.startsWith("<guidelines>"));
    assert.ok(system.includes("<task>"));
    assert.ok(system.includes("<state>"));
    assert.ok(system.includes("<memory>"));
    assert.ok(system.includes("There is no required format"));
    assert.deepEqual(
      db.messages.map((row) => (row.payload as Record<string, unknown>).role),
      ["system"],
    );
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system"],
    );
    assert.equal(result.generating, false);
    assert.ok(!loop.generations.isAgentBusy("a_1"));
  });

  test("a run snapshots the guild's tool-result turns for an agent that sets none, and the agent's own over the guild's", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    db.agent.guild_keep_tool_result_generations = 3;
    db.agent.config = { ...AGENT_CONFIG, keep_tool_result_generations: null };
    await loop.runs.createRun("a_1", null);
    assert.equal((db.run?.config_snapshot as Record<string, unknown>).keep_tool_result_generations, 3);
    db.agent.config = { ...AGENT_CONFIG, keep_tool_result_generations: 1 };
    await loop.runs.createRun("a_1", null);
    assert.equal((db.run?.config_snapshot as Record<string, unknown>).keep_tool_result_generations, 1);
  });

  test("create_run_with_message_appends_user_and_starts_generation", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const result = await loop.runs.createRun("a_1", "hello");
    assert.equal(db.create_args?.user_content, "hello");
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system", "ui"],
    );
    assert.deepEqual(db.messages[1]?.payload, { role: "user", content: "hello" });
    assert.deepEqual(db.messages[1]?.metadata, { generation: 1, source: "ui" });
    assert.equal(result.generating, true);
    assert.ok(loop.generations.isAgentBusy("a_1"));
  });

  test("create_run_stores_attachment_refs_on_the_user_row", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const attachments = [
      { id: "att_1", filename: "shot.png", mime: "image/png", kind: "image" as const },
    ];
    await loop.runs.createRun("a_1", "", attachments);
    assert.equal(db.create_args?.user_content, "");
    assert.deepEqual(db.messages[1]?.payload, { role: "user", content: "" });
    assert.deepEqual(db.messages[1]?.metadata, {
      generation: 1,
      source: "ui",
      attachments,
    });
  });

  test("add_message_stores_attachment_refs", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const created = await loop.runs.createRun("a_1", null);
    const attachments = [
      { id: "att_2", filename: "note.jpg", mime: "image/jpeg", kind: "image" as const },
    ];
    await loop.addMessage(String(created.id), "look", attachments);
    const user = db.messages.find((row) => (row.payload as { role?: string }).role === "user");
    assert.deepEqual(user?.payload, { role: "user", content: "look" });
    assert.deepEqual(user?.metadata, { generation: 1, source: "ui", attachments });
  });

  test("create_run_group_context_keeps_last_ten", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    db.group_messages = Array.from({ length: 12 }, (_, index) => ({
      id: index + 1,
      guild_id: "guild_1",
      seq: index + 1,
      author_type: "user",
      author_name: "user",
      author_agent_id: null,
      content: `m${index + 1}`,
      tagged_names: [],
      tagged_agent_ids: [],
    }));
    await loop.runs.createRun("a_1", "hello");
    const state = parsedState(String(db.create_args?.system_content));
    const history = (state.group as { history: Array<{ content: string }> }).history;
    assert.deepEqual(
      history.map((item) => item.content),
      Array.from({ length: 10 }, (_, index) => `m${index + 3}`),
    );
    assert.equal(history.length, CONTEXT_HISTORY_LIMIT);
  });

  test("create_run_group_context_uses_typesafe_history_and_falls_back", async () => {
    const { db, notes, tmp } = await seededLoop();
    db.group_messages = Array.from({ length: 15 }, (_, index) => ({
      id: index + 1,
      guild_id: "guild_1",
      seq: index + 1,
      author_type: "user",
      author_name: "user",
      author_agent_id: null,
      content: `m${index + 1}`,
      tagged_names: [],
      tagged_agent_ids: [],
    }));
    const keepLatestAndOne = createGroupRouter({
      client: createTypeSafeClient({
        evaluate: async ({ questions }) => ({
          model: "jev-latest",
          answers: Object.fromEntries(
            Object.keys(questions).map((id) => [
              id,
              { type: "noul" as const, noul: id === "keep_5" ? 0.9 : 0.1 },
            ]),
          ),
        }),
      }),
    });
    const loop = makeLoop(db, notes, path.join(tmp, "workspaces"), new FakeSandboxes(), {
      groupRouter: keepLatestAndOne,
    });
    loop.generateInBackground = () => undefined;
    await loop.runs.createRun("a_1", "hello");
    const state = parsedState(String(db.create_args?.system_content));
    const history = (state.group as { history: Array<{ content: string }> }).history;
    assert.deepEqual(
      history.map((item) => item.content),
      ["m5", "m7", "m8", "m9", "m10", "m11", "m12", "m13", "m14", "m15"],
    );
  });

  test("create_run_without_message_is_allowed_while_agent_is_busy", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    await loop.beginGeneration("r_other", "a_1");
    const result = await loop.runs.createRun("a_1", null);
    assert.equal(db.create_args?.user_content, null);
    assert.equal(result.generating, false);
    assert.ok(!loop.generations.isGenerating(String(result.id)));
  });

  test("list_run_payloads_only_marks_active_run_as_generating", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    await loop.runs.createRun("a_1", null);
    const pastRun = { ...db.run, id: "r_past" };
    const activeRun = { ...db.run, id: "r_active" };
    db.listRuns = async () => [activeRun as Record<string, unknown>, pastRun as Record<string, unknown>];
    await loop.beginGeneration("r_active", "a_1");
    const payloads = await loop.listRunViews("a_1");
    const byId = Object.fromEntries(payloads.map((item) => [String(item.id), item]));
    assert.equal(byId.r_active?.generating, true);
    assert.equal(byId.r_past?.generating, false);
  });

  test("create_run_with_message_conflicts_while_agent_is_busy", async () => {
    const { loop } = await seededLoop();
    await loop.beginGeneration("r_other", "a_1");
    await assert.rejects(() => loop.runs.createRun("a_1", "hello"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /already generating/);
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("first_user_message_on_idle_run_is_generation_one", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const created = await loop.runs.createRun("a_1", null);
    await loop.addMessage(String(created.id), "hello");
    const user = db.messages[db.messages.length - 1];
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system", "ui"],
    );
    assert.deepEqual(user?.payload, { role: "user", content: "hello" });
    assert.deepEqual(user?.metadata, { generation: 1, source: "ui" });
    assert.equal(user?.seq, 1);
  });

  test("later_turn_does_not_reinject_state", async () => {
    const { loop, db } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const created = await loop.runs.createRun("a_1", "hello");
    loop.endGeneration(String(created.id));
    await loop.addMessage(String(created.id), "again");
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system", "ui", "ui"],
    );
    assert.deepEqual(db.messages[db.messages.length - 1]?.payload, { role: "user", content: "again" });
    assert.deepEqual(db.messages[db.messages.length - 1]?.metadata, { generation: 2, source: "ui" });
  });

  test("later_turn_keeps_opening_state_when_notes_change", async () => {
    const { loop, db, notes } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const created = await loop.runs.createRun("a_1", "hello");
    const opening = parsedState(String(db.create_args?.system_content));
    loop.endGeneration(String(created.id));
    await notes.writePrivateNote("acme", "research", "researcher", "hello.md", "note");
    await loop.addMessage(String(created.id), "again");
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system", "ui", "ui"],
    );
    assert.ok(!("notes" in opening));
    assert.deepEqual(opening.collections, []);
    assert.deepEqual(db.messages[db.messages.length - 1]?.payload, { role: "user", content: "again" });
  });

  test("later_turn_keeps_opening_memory", async () => {
    const { loop, db, notes } = await seededLoop();
    loop.generateInBackground = () => undefined;
    const created = await loop.runs.createRun("a_1", "hello");
    loop.endGeneration(String(created.id));
    await notes.writeMemory("acme", "research", "researcher", "inbox", {
      source: "r_test",
      replacedBy: "run r_test (direct)",
    });
    await loop.addMessage(String(created.id), "again");
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system", "ui", "ui"],
    );
    assert.deepEqual(db.messages[db.messages.length - 1]?.payload, { role: "user", content: "again" });
    assert.deepEqual(db.messages[db.messages.length - 1]?.metadata, { generation: 2, source: "ui" });
  });

  test("org concurrent cap rejects a second busy agent", async () => {
    const db = new FakeDB({});
    const agents: Record<string, Record<string, unknown>> = {
      a_1: { ...db.agent, id: "a_1", org_id: "org_1" },
      a_2: { ...db.agent, id: "a_2", instance_id: "a_2", org_id: "org_1" },
    };
    db.getAgent = async (agentId: string) => agents[agentId] ?? null;
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), {}, {
      policy: limitedPolicy({ maxConcurrentRuns: 1 }),
    });
    await loop.beginGeneration("r_1", "a_1");
    await assert.rejects(() => loop.beginGeneration("r_2", "a_2"), (error: unknown) => {
      assert.ok(error instanceof ConflictError);
      assert.match(error.message, /plan limit reached: concurrent generations/);
      return true;
    });
  });

  test("hydrate_runs_with_the_inlined_task_and_the_memory_the_store_gives_the_agent", async () => {
    const { notes, tmp } = await seededLoop();
    const asked: string[] = [];
    const artifacts = {
      async agentTask(agent: { id: string }) {
        asked.push(agent.id);
        return { expanded: { ok: true, text: "Follow the inlined rules." }, memoryText: "- remembered" };
      },
    };
    const loop = makeLoop(new FakeDB({}), notes, path.join(tmp, "workspaces"), new FakeSandboxes(), {
      artifacts: artifacts as never,
    });
    const [, task, memory] = await loop.preparation.prompts(agentRow({ task: "Follow ![[org/org_1/rules.md]]" }));
    assert.equal(task, "Follow the inlined rules.");
    assert.equal(memory, "- remembered");
    assert.deepEqual(asked, ["a_1"]);
  });

  test("hydrate_refuses_a_run_whose_task_embeds_the_store_refuses", async () => {
    const { notes, tmp } = await seededLoop();
    const artifacts = {
      async agentTask() {
        return { expanded: { ok: false, error: "embed budget exceeded" }, memoryText: "" };
      },
    };
    const loop = makeLoop(new FakeDB({}), notes, path.join(tmp, "workspaces"), new FakeSandboxes(), {
      artifacts: artifacts as never,
    });
    await assert.rejects(loop.preparation.prompts(agentRow({})), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.equal(error.status, 422);
      assert.equal(error.message, "embed budget exceeded");
      return true;
    });
  });
});
