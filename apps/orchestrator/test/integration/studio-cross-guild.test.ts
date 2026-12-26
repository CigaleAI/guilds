import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { buildApp } from "../../src/app.js";
import { addAgent } from "../../src/agents/service.js";
import { listAccess } from "../../src/artifacts/access-lists.js";
import { agentActor, operatorActor } from "../../src/artifacts/actors.js";
import { getByDisplayPath, writeNote } from "../../src/artifacts/notes.js";
import { noteDisplayPath } from "../../src/artifacts/paths.js";
import { ArtifactFiles } from "../../src/artifacts/files.js";
import { artifactStore, homedActor, type ArtifactStore } from "../../src/artifacts/store.js";
import { getAgent } from "../../src/db/agents.js";
import type { Database } from "../../src/db/client.js";
import { listConfigChanges } from "../../src/db/config-changes.js";
import {
  getConversationMessage,
  insertConversationMessage,
  listConversationMessages,
  nextConversationSeq,
  updateConversationMessage,
  type ConversationMessageRow,
} from "../../src/db/conversations.js";
import { getGuild, hiddenGuildsFor, insertGuild, setGuildOperator } from "../../src/db/guilds.js";
import { insertMember, insertOrg } from "../../src/db/orgs.js";
import { withTransaction } from "../../src/db/pg.js";
import { getStudioSession } from "../../src/db/studio.js";
import { insertUser } from "../../src/db/users.js";
import { MemoryBlobStore } from "../../src/lib/blob-store.js";
import type { JsonObject } from "../../src/lib/json.js";
import { NotesError } from "../../src/notes/errors.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { viewEditRequest } from "../../src/studio/edit-answers.js";
import { findEditRecord, markEdit } from "../../src/studio/edits.js";
import { StudioService } from "../../src/studio/index.js";
import { studioToolMap, type StudioToolCall, type StudioToolDeps } from "../../src/studio/tools.js";
import { systemActor } from "../helpers/agents.js";
import { tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { agentConfig } from "../helpers/generation.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { userRow } from "../helpers/users.js";

// The coach past its source guild, `guild_src`. The operator administers `guild_src`, `guild_b`, and
// `guild_c`, sees `guild_view` without operating it, and does not see the private `guild_vault`;
// `guild_foreign` is in another organisation.

const AUTH = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const OTHER = "user_other";
const READ = "studio_get_file_access";
const SHARE = "studio_edit_file_access";
const PROFILE = "studio_edit_agent_profile";

const dbName = uniqueDbName("agent_platform_studio_cross_guild");
let database: Database;
let app: FastifyInstance;
let artifacts: ArtifactStore;
let studio: StudioService;
let toolDeps: StudioToolDeps;
let notes: NotesStore;
/** How Studio moves a renamed agent's notes folder; a test that fails the move replaces it. */
let moveNotes: NotesStore["renameAgent"];

const operator = operatorActor({ orgId: "org_home", actorId: "user_operator", actorName: "operator" });

before(async () => {
  database = await connect(await createIsolatedDatabase(dbName));
  const db = database.pool;
  notes = new NotesStore(tempDir("guilds-studio-cross-guild-"), templatesRoot());
  await notes.ensureSystemPrompt();
  moveNotes = (...names) => notes.renameAgent(...names);
  await connectModelProvider(db, "org_home", "deepinfra");
  artifacts = artifactStore(db, templatesRoot());
  const scripts = agentScripts(db);
  const schedules = agentSchedules(db);
  studio = new StudioService({
    db,
    artifacts,
    scripts,
    schedules,
    notes: { renameAgent: (...names) => moveNotes(...names) },
    notesSystemPath: notes.systemPath(),
  });
  app = await buildApp(database, { db, notes, artifacts, scripts, schedules, studio });
  toolDeps = {
    artifacts,
    db,
    schedules,
    drafts: studio.deps.drafts,
    preview: studio.deps.preview,
    notesSystemPath: notes.systemPath(),
  };

  const now = new Date();
  await insertUser(db, { userId: OTHER, name: "other", image: null, email: "other@example.com" }, now);
  await insertMember(db, { org_id: "org_home", user_id: OTHER, role: "member" }, now);
  await insertOrg(db, { orgId: "org_foreign", name: "Foreign", slug: "foreign", userId: OTHER }, now);
  for (const [guildId, creatorUserId, visibility, orgId] of [
    ["guild_src", "user_operator", "org", "org_home"],
    ["guild_b", "user_operator", "org", "org_home"],
    ["guild_c", "user_operator", "org", "org_home"],
    ["guild_view", OTHER, "org", "org_home"],
    ["guild_vault", OTHER, "private", "org_home"],
    ["guild_foreign", OTHER, "org", "org_foreign"],
  ] as const) {
    await insertGuild(
      db,
      { guildId, name: guildId.replace("guild_", "") + "-guild", orgId, creatorUserId, visibility, about: `About ${guildId}.` },
      now,
    );
  }
  for (const [agentId, guildId, name, orgId] of [
    ["a_src", "guild_src", "scout", "org_home"],
    ["a_b", "guild_b", "scout-b", "org_home"],
    ["a_c", "guild_c", "scout-c", "org_home"],
    ["a_view", "guild_view", "watcher", "org_home"],
    ["a_vault", "guild_vault", "keeper", "org_home"],
    ["a_foreign", "guild_foreign", "stranger", "org_foreign"],
  ] as const) {
    const config = agentConfig({ model: TEST_MODEL });
    await addAgent(
      { db, notes, artifacts },
      { agent: { agentId, guildId, name, config, focus: `Focus of ${agentId}` }, task: `Task of ${agentId}`, placement: {} },
      systemActor(orgId, { guildId, agentId }),
      now,
    );
  }
});

after(async () => {
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

/** One Studio session on `guild_src`: its tools called as the coach calls them, and its edits answered as the operator does. */
class Coach {
  constructor(readonly sessionId: string) {}

  static async open(): Promise<Coach> {
    const created = await app.inject({
      method: "POST",
      url: "/api/studio/sessions",
      headers: AUTH,
      payload: { mode: "optimize", source_guild_id: "guild_src", coach_config: { model: TEST_MODEL, temperature: 0.2 } },
    });
    assert.equal(created.statusCode, 200, created.body);
    return new Coach(String(created.json().id));
  }

  /** The tool's result, committed to the session's log as the runner commits it. */
  async call(name: string, args: JsonObject): Promise<{ result: JsonObject; seq: number }> {
    const db = database.pool;
    const session = await getStudioSession(db, this.sessionId);
    assert.ok(session);
    const call: StudioToolCall = {
      session,
      user: userRow({ id: "user_operator", name: "operator" }),
      orgId: "org_home",
      sourceGuildId: "guild_src",
      hidden: await hiddenGuildsFor(db, "org_home", "user_operator"),
      generation: 1,
    };
    const tool = studioToolMap().get(name);
    assert.ok(tool, name);
    const result = await tool.handler(toolDeps, call, args);
    const seq = await nextConversationSeq(db, "studio", this.sessionId);
    const id = `call_${seq}`;
    const row = { session_id: this.sessionId, generation: 1 };
    await insertConversationMessage(
      db,
      "studio",
      {
        ...row,
        seq,
        payload: { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
        metadata: { generation: 1 },
      },
      new Date(),
    );
    await insertConversationMessage(
      db,
      "studio",
      {
        ...row,
        seq: seq + 1,
        payload: { role: "tool", tool_call_id: id, content: JSON.stringify({ tool_message_seq: seq + 1, ...result }) },
        metadata: { generation: 1, tool_name: name },
      },
      new Date(),
    );
    return { result, seq: seq + 1 };
  }

  async read(name: string, args: JsonObject = {}): Promise<JsonObject> {
    return (await this.call(name, args)).result;
  }

  async focus(guildId: string | null): Promise<JsonObject> {
    return this.read("studio_focus_guild", { guild_id: guildId });
  }

  /** The seq of a proposal to change the grants `changes` names on the file at `path`. */
  async proposeShare(path: string, changes: JsonObject[]): Promise<number> {
    const access = await this.read(READ, { display_path: path });
    const { seq } = await this.call(SHARE, {
      kind: access.kind ?? null,
      file_id: access.file_id ?? null,
      base_revision: access.access_revision ?? null,
      changes,
      reason: "The other guild needs it.",
    });
    return seq;
  }

  /** The seq of a proposal to change `fields` of an agent of the focused guild. */
  async proposeProfile(guildId: string, agentId: string, fields: JsonObject): Promise<number> {
    const agent = await this.read("studio_get_focused_agent", { agent_id: agentId });
    const { seq } = await this.call(PROFILE, {
      guild_id: guildId,
      agent_id: agentId,
      base_revision: agent.revision ?? null,
      reason: "The evidence says so.",
      ...fields,
    });
    return seq;
  }

  async view(seq: number): Promise<{ status: string; stale: boolean; effects: string[]; error?: string; live: string; proposed: string }> {
    const response = await app.inject({ method: "GET", url: `/api/studio/sessions/${this.sessionId}/edits/${seq}`, headers: AUTH });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  }

  async answer(seq: number, decision: "apply" | "decline"): Promise<{ status: number; body: string }> {
    const response = await app.inject({
      method: "POST",
      url: `/api/studio/sessions/${this.sessionId}/edits/${seq}`,
      headers: AUTH,
      payload: { decision },
    });
    return { status: response.statusCode, body: response.body };
  }

  /** Opens the session as the app does, which clears a lost focus. */
  async reopen(): Promise<void> {
    const response = await app.inject({ method: "GET", url: `/api/studio/sessions/${this.sessionId}`, headers: AUTH });
    assert.equal(response.statusCode, 200, response.body);
  }

  async message(seq: number): Promise<ConversationMessageRow> {
    const message = await getConversationMessage(database.pool, "studio", this.sessionId, seq);
    assert.ok(message);
    return message;
  }

  async lastMessage(): Promise<ConversationMessageRow> {
    return this.message((await nextConversationSeq(database.pool, "studio", this.sessionId)) - 1);
  }
}

/** A note homed in `guild_src` that it writes, and its display path and id. */
async function sourceNote(key: string): Promise<{ id: string; path: string }> {
  const actor = operatorActor({ orgId: "org_home", actorId: "user_operator", actorName: "operator", guildId: "guild_src" });
  const { row } = await writeNote(artifacts, actor, {
    key,
    content: `Text of ${key}.\n`,
    title: key,
    startingAccess: [{ type: "guild", id: "guild_src", mode: "write" }],
  });
  return { id: row.id, path: noteDisplayPath("org_home", row.key) };
}

/** A note's rows as `type:id:mode`, whoever they name. */
async function grantsOf(noteId: string): Promise<string[]> {
  const entries = await listAccess(artifacts, operator, { kind: "note", id: noteId });
  return entries.map((entry) => `${entry.type}:${entry.id}:${entry.mode}`).sort();
}

/** Whether the agent `agentId` of `guildId` reads the note at `path`. */
async function agentReads(guildId: string, agentId: string, path: string): Promise<boolean> {
  const actor = agentActor({ orgId: "org_home", guildId, agentId, agentName: agentId });
  return (await getByDisplayPath(artifacts, actor, path).catch(() => null)) !== null;
}

/** Runs `work` while the operator's role on `guildId` is `role`, and makes them its admin again. */
async function withRole(guildId: string, role: "operator" | null, work: () => Promise<void>): Promise<void> {
  await setGuildOperator(database.pool, { guild_id: guildId, user_id: OTHER, role: "admin" }, new Date());
  await setGuildOperator(database.pool, { guild_id: guildId, user_id: "user_operator", role }, new Date());
  try {
    await work();
  } finally {
    await setGuildOperator(database.pool, { guild_id: guildId, user_id: "user_operator", role: "admin" }, new Date());
  }
}

async function setVisibility(guildId: string, visibility: "org" | "private"): Promise<void> {
  await database.pool.query("UPDATE guilds SET visibility = $2 WHERE id = $1", [guildId, visibility]);
}

test("the guild list holds every guild the operator sees with their role, and no hidden or foreign one", async () => {
  const coach = await Coach.open();
  const result = await coach.read("studio_list_guilds");
  const guilds = result.guilds as Array<{ guild_id: string; source: boolean; operator_role: string }>;
  assert.deepEqual(
    guilds.map((guild) => [guild.guild_id, guild.source, guild.operator_role]).sort(),
    [
      ["guild_b", false, "admin"],
      ["guild_c", false, "admin"],
      ["guild_src", true, "admin"],
      ["guild_view", false, "viewer"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(result), /vault|foreign/);
});

test("the guild list tells a guild the operator works in from one they administer, and drops one hidden since", async () => {
  const coach = await Coach.open();
  const roles = async () => {
    const { guilds } = await coach.read("studio_list_guilds");
    return new Map((guilds as Array<{ guild_id: string; operator_role: string }>).map((guild) => [guild.guild_id, guild.operator_role]));
  };
  await withRole("guild_c", "operator", async () => {
    assert.equal((await roles()).get("guild_c"), "operator");
  });
  assert.equal((await roles()).get("guild_c"), "admin");
  await setVisibility("guild_view", "private");
  try {
    assert.equal((await roles()).has("guild_view"), false);
  } finally {
    await setVisibility("guild_view", "org");
  }
});

test("a session starts unfocused, focuses one guild, switches, and clears", async () => {
  const coach = await Coach.open();
  await assert.rejects(coach.read("studio_list_focused_agents"), /no guild is focused/);
  await coach.focus("guild_b");
  assert.match(JSON.stringify(await coach.read("studio_list_focused_agents")), /"agent_id":"a_b"/);
  await coach.focus("guild_c");
  assert.match(JSON.stringify(await coach.read("studio_list_focused_agents")), /"agent_id":"a_c"/);
  await coach.focus(null);
  await assert.rejects(coach.read("studio_list_focused_agents"), /no guild is focused/);
  await coach.focus("guild_b");
  await assert.rejects((await Coach.open()).read("studio_list_focused_agents"), /no guild is focused/);
  await assert.rejects(coach.focus("guild_src"), /this is the source guild/);
});

test("a hidden, a foreign, and an unknown guild are refused with the same answer", async () => {
  const coach = await Coach.open();
  for (const guildId of ["guild_vault", "guild_foreign", "guild_missing"]) {
    await assert.rejects(coach.focus(guildId), { name: "StudioNotFoundError", message: "guild not found" }, guildId);
  }
  await coach.focus("guild_b");
  for (const agentId of ["a_vault", "a_foreign", "a_c", "a_missing"]) {
    await assert.rejects(
      coach.read("studio_get_focused_agent", { agent_id: agentId }),
      (error: Error) => !/Task of|Focus of|keeper|stranger/.test(error.message),
      agentId,
    );
  }
});

test("a focused guild the operator can no longer see reads as a cleared focus", async () => {
  const coach = await Coach.open();
  await coach.focus("guild_view");
  await setVisibility("guild_view", "private");
  try {
    await assert.rejects(coach.read("studio_list_focused_agents"), /no longer visible to the operator, so the focus is cleared/);
    await assert.rejects(coach.read("studio_get_focused_agent", { agent_id: "a_view" }), /no guild is focused/);
  } finally {
    await setVisibility("guild_view", "org");
  }
});

/** Runs `work` while `guild_c` is hidden from the operator, and shows it to them as its admin again. */
async function withHiddenGuildC(work: () => Promise<void>): Promise<void> {
  await withRole("guild_c", null, async () => {
    await setVisibility("guild_c", "private");
    try {
      await work();
    } finally {
      await setVisibility("guild_c", "org");
    }
  });
}

test("a focus lost with its guild stays cleared once the guild is seen again, and its proposals stay refused", async () => {
  const observers: Array<[string, (coach: Coach, seq: number) => Promise<void>]> = [
    ["a read of the guild", async (coach) => assert.rejects(coach.read("studio_list_focused_agents"), /the focus is cleared/)],
    ["a refused focus", async (coach) => assert.rejects(coach.focus("guild_c"), /guild not found/)],
    ["the proposal's card", async (coach, seq) => assert.match((await coach.view(seq)).error ?? "", /the guild focus changed/)],
    ["an apply", async (coach, seq) => assert.equal((await coach.answer(seq, "apply")).status, 409)],
  ];
  for (const [observer, observe] of observers) {
    const coach = await Coach.open();
    const note = await sourceNote(`lost-by-${observer.replaceAll(/[^a-z]+/g, "-")}.md`);
    await coach.focus("guild_c");
    const share = await coach.proposeShare(note.path, [{ guild_id: "guild_c" }]);
    const profile = await coach.proposeProfile("guild_c", "a_c", { focus: "Changed" });
    await withHiddenGuildC(() => observe(coach, profile));

    await assert.rejects(coach.read("studio_list_focused_agents"), /no guild is focused/, observer);
    for (const seq of [share, profile]) {
      const refused = await coach.answer(seq, "apply");
      assert.equal(refused.status, 409, observer);
      assert.match(refused.body, /the guild focus changed/, observer);
    }
    await coach.focus("guild_c");
    assert.equal((await coach.answer(profile, "apply")).status, 409, `${observer}, then focused again`);
    assert.deepEqual(await grantsOf(note.id), ["guild:guild_src:write"], observer);
  }
  assert.equal((await getAgent(database.pool, "a_c"))?.focus, "Focus of a_c");
});

/** Hides `guild_c` from the operator in the transaction `client` runs. */
async function hideGuildC(client: pg.PoolClient): Promise<void> {
  await setGuildOperator(client, { guild_id: "guild_c", user_id: OTHER, role: "admin" }, new Date());
  await setGuildOperator(client, { guild_id: "guild_c", user_id: "user_operator", role: null }, new Date());
  await client.query("UPDATE guilds SET visibility = 'private' WHERE id = 'guild_c'");
}

async function showGuildC(): Promise<void> {
  await setVisibility("guild_c", "org");
  await setGuildOperator(database.pool, { guild_id: "guild_c", user_id: "user_operator", role: "admin" }, new Date());
}

/** What `act` gives when it runs into the rows `change` holds, and goes on once `change` commits. */
async function actAcrossCommit<T>(change: (client: pg.PoolClient) => Promise<void>, act: () => Promise<T>): Promise<T> {
  const acting = await withTransaction(database.pool, async (client) => {
    await change(client);
    const result = act();
    const waiting = "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
    for (const deadline = Date.now() + 10_000; !(await database.pool.query(waiting)).rows.length; ) {
      assert.ok(Date.now() < deadline, "nothing waited on the change");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return { result };
  });
  return acting.result;
}

test("a guild lost while its proposal is applied clears the focus for good, and the proposal stays refused", async () => {
  const losses: Array<[string, number, (client: pg.PoolClient, sessionId: string) => Promise<void>]> = [
    [
      "before the focus is checked",
      409,
      async (client, sessionId) => {
        await client.query("SELECT 1 FROM studio_sessions WHERE id = $1 FOR UPDATE", [sessionId]);
        await hideGuildC(client);
      },
    ],
    ["after the focus is checked", 404, hideGuildC],
  ];
  for (const [when, status, lose] of losses) {
    const coach = await Coach.open();
    await coach.focus("guild_c");
    const seq = await coach.proposeProfile("guild_c", "a_c", { focus: "Changed" });
    try {
      const refused = await actAcrossCommit((client) => lose(client, coach.sessionId), () => coach.answer(seq, "apply"));
      assert.equal(refused.status, status, `${when}: ${refused.body}`);
    } finally {
      await showGuildC();
    }
    const again = await coach.answer(seq, "apply");
    assert.equal(again.status, 409, `${when}: ${again.body}`);
    assert.match(again.body, /the guild focus changed/, when);
    assert.equal((await coach.message(seq)).metadata.guild_focus_cleared, true, when);
    await assert.rejects(coach.read("studio_list_focused_agents"), /no guild is focused/, when);
    assert.equal((await coach.view(seq)).status, "pending", when);
    assert.equal((await getAgent(database.pool, "a_c"))?.focus, "Focus of a_c", when);
  }
});

test("a guild lost as its proposal is reviewed clears the focus for good", async () => {
  const coach = await Coach.open();
  await coach.focus("guild_c");
  const seq = await coach.proposeProfile("guild_c", "a_c", { focus: "Changed" });
  const session = await getStudioSession(database.pool, coach.sessionId);
  assert.ok(session);
  await withHiddenGuildC(() =>
    assert.rejects(viewEditRequest(studio.deps, session, userRow({ id: "user_operator", name: "operator" }), seq), {
      name: "LostGuildFocusError",
      status: 409,
    }),
  );
  assert.equal((await coach.message(seq)).metadata.guild_focus_cleared, true);
  assert.match((await coach.view(seq)).error ?? "", /the guild focus changed/);
  assert.equal((await coach.answer(seq, "apply")).status, 409);
  assert.equal((await getAgent(database.pool, "a_c"))?.focus, "Focus of a_c");
});

test("clearing a lost focus adds its marker alone to the last message", async () => {
  const coach = await Coach.open();
  await coach.focus("guild_c");
  const before = await coach.lastMessage();
  await withHiddenGuildC(() => coach.reopen());
  assert.deepEqual(await coach.lastMessage(), { ...before, metadata: { ...before.metadata, guild_focus_cleared: true } });
});

test("clearing a lost focus keeps a change of the last message committed meanwhile", async () => {
  const coach = await Coach.open();
  await coach.focus("guild_c");
  const last = await coach.lastMessage();
  const payload = { role: "tool" as const, tool_call_id: "call_rewritten", content: JSON.stringify({ focused_guild_id: "guild_c" }) };
  const metadata = { ...last.metadata, detail: "written meanwhile" };
  await withHiddenGuildC(() =>
    actAcrossCommit(
      async (client) => {
        await updateConversationMessage(client, "studio", { session_id: coach.sessionId, seq: last.seq, payload, metadata });
      },
      () => coach.reopen(),
    ),
  );
  const marked = await coach.lastMessage();
  assert.deepEqual(marked.payload, payload);
  assert.deepEqual(marked.metadata, { ...metadata, guild_focus_cleared: true });
});

/** The seq of a proposal to give the source guild the description `description`. */
async function proposeDescription(coach: Coach, description: string): Promise<number> {
  return (await coach.call("studio_edit_guild", { description, reason: "It names no outcome." })).seq;
}

test("a marker on a proposal's message survives its apply and its decline", async () => {
  for (const [decision, status] of [["apply", "applied"], ["decline", "declined"]] as const) {
    const coach = await Coach.open();
    await coach.focus("guild_c");
    const seq = await proposeDescription(coach, `Marked, then ${status}.`);
    await withHiddenGuildC(() => coach.reopen());
    const answered = await coach.answer(seq, decision);
    assert.equal(answered.status, 200, answered.body);
    const { metadata } = await coach.message(seq);
    assert.deepEqual([metadata.edit_status, metadata.guild_focus_cleared, metadata.tool_name], [status, true, "studio_edit_guild"]);
  }
});

test("a marker written after a proposal was read survives its answer", async () => {
  const coach = await Coach.open();
  await coach.focus("guild_c");
  const seq = await proposeDescription(coach, "Never written.");
  const record = findEditRecord(await listConversationMessages(database.pool, "studio", coach.sessionId), seq);
  await withHiddenGuildC(() => coach.reopen());
  await markEdit(database.pool, coach.sessionId, record, { status: "declined", version: null, userId: "user_operator" });
  const { metadata } = await coach.message(seq);
  assert.deepEqual([metadata.edit_status, metadata.guild_focus_cleared], ["declined", true]);
});

test("a marker written while a rename moves its notes survives the request waiting again", async () => {
  const coach = await Coach.open();
  await coach.focus("guild_c");
  const seq = await coach.proposeProfile("guild_c", "a_c", { name: "renamed" });
  const working = moveNotes;
  moveNotes = async () => {
    await withHiddenGuildC(() => coach.reopen());
    throw new NotesError("agent folder already exists: renamed");
  };
  try {
    assert.equal((await coach.answer(seq, "apply")).status, 409);
  } finally {
    moveNotes = working;
  }
  assert.deepEqual((await coach.message(seq)).metadata, {
    generation: 1,
    tool_name: PROFILE,
    guild_focus_cleared: true,
  });
  assert.equal((await getAgent(database.pool, "a_c"))?.name, "scout-c");
  assert.match((await coach.answer(seq, "apply")).body, /the guild focus changed/);
});

test("a session that never focused a guild opens, lists its messages, and applies an edit of its source guild", async () => {
  const coach = await Coach.open();
  const seq = await proposeDescription(coach, "Coordinate the digest.");
  const stored = await listConversationMessages(database.pool, "studio", coach.sessionId);
  await coach.reopen();
  const listed = await app.inject({ method: "GET", url: `/api/studio/sessions/${coach.sessionId}/messages`, headers: AUTH });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.deepEqual(listed.json(), JSON.parse(JSON.stringify(stored)));
  assert.doesNotMatch(listed.body, /guild_focus_cleared|studio_focus_guild"/);

  const applied = await coach.answer(seq, "apply");
  assert.equal(applied.status, 200, applied.body);
  assert.equal((await getGuild(database.pool, "guild_src"))?.description, "Coordinate the digest.");
  const { metadata } = await coach.message(seq);
  assert.deepEqual([metadata.edit_status, metadata.guild_focus_cleared], ["applied", undefined]);
});

test("a stored proposal Studio cannot read is not found, and nothing is written", async () => {
  const coach = await Coach.open();
  const note = await sourceNote("unreadable.md");
  await coach.focus("guild_c");
  const share = await coach.proposeShare(note.path, [{ guild_id: "guild_c" }]);
  const profile = await coach.proposeProfile("guild_c", "a_c", { focus: "Changed" });
  const rewriteResult = async (seq: number, rewrite: (content: string) => string) => {
    const { payload, metadata } = await coach.message(seq);
    assert.ok(payload.role === "tool");
    const content = rewrite(payload.content);
    await updateConversationMessage(database.pool, "studio", { session_id: coach.sessionId, seq, payload: { ...payload, content }, metadata });
  };
  const rewriteEdit = (seq: number, rewrite: (edit: JsonObject) => JsonObject) =>
    rewriteResult(seq, (content) => {
      const body = JSON.parse(content);
      return JSON.stringify({ ...body, edit: rewrite(body.edit) });
    });
  const breaks: Array<[string, (seq: number) => Promise<void>]> = [
    [
      "an unknown edit tool",
      async (seq) => {
        const { payload, metadata } = await coach.message(seq - 1);
        assert.ok(payload.role === "assistant");
        const calls = payload.tool_calls?.map((call) => ({ ...call, function: { ...call.function, name: "studio_edit_future" } })) ?? [];
        const session_id = coach.sessionId;
        await updateConversationMessage(database.pool, "studio", { session_id, seq: seq - 1, payload: { ...payload, tool_calls: calls }, metadata });
        const result = await coach.message(seq);
        await updateConversationMessage(database.pool, "studio", { ...result, metadata: { ...result.metadata, tool_name: "studio_edit_future" } });
      },
    ],
    ["content that is not JSON", (seq) => rewriteResult(seq, (content) => content.slice(0, -1))],
    ["an unknown kind", (seq) => rewriteEdit(seq, (edit) => ({ ...edit, kind: "future" }))],
    ["no focus_seq", (seq) => rewriteEdit(seq, ({ focus_seq: _, ...edit }) => edit)],
    ["a focus_seq that is no seq", (seq) => rewriteEdit(seq, (edit) => ({ ...edit, focus_seq: String(edit.focus_seq) }))],
  ];
  for (const seq of [share, profile]) {
    assert.equal((await coach.view(seq)).error, undefined);
    const [call, result] = [await coach.message(seq - 1), await coach.message(seq)];
    for (const [broken, breakProposal] of breaks) {
      await breakProposal(seq);
      const stored = await coach.message(seq);
      const viewed = await app.inject({ method: "GET", url: `/api/studio/sessions/${coach.sessionId}/edits/${seq}`, headers: AUTH });
      assert.equal(viewed.statusCode, 404, `${broken}: ${viewed.body}`);
      const refused = await coach.answer(seq, "apply");
      assert.equal(refused.status, 404, `${broken}: ${refused.body}`);
      assert.deepEqual(await coach.message(seq), stored, broken);
      await updateConversationMessage(database.pool, "studio", call);
      await updateConversationMessage(database.pool, "studio", result);
    }
  }
  assert.deepEqual(await grantsOf(note.id), ["guild:guild_src:write"]);
  assert.equal((await getAgent(database.pool, "a_c"))?.focus, "Focus of a_c");
});

test("a proposal applied twice, in turn or at once, writes once", async () => {
  const coach = await Coach.open();
  const applyTwice: Array<[string, (seq: number) => Promise<Array<{ status: number; body: string }>>]> = [
    ["in turn", async (seq) => [await coach.answer(seq, "apply"), await coach.answer(seq, "apply")]],
    ["at once", (seq) => Promise.all([coach.answer(seq, "apply"), coach.answer(seq, "apply")])],
  ];
  for (const [how, apply] of applyTwice) {
    const note = await sourceNote(`replayed-${how.replace(" ", "-")}.md`);
    const seq = await coach.proposeShare(note.path, [{ guild_id: "guild_b" }]);
    const [first, second] = (await apply(seq)).sort((a, b) => a.status - b.status);
    assert.deepEqual([first?.status, second?.status], [200, 409], how);
    assert.match(second?.body ?? "", /edit request is already applied/, how);
    assert.deepEqual(await grantsOf(note.id), ["guild:guild_b:read", "guild:guild_src:write"], how);
    assert.equal((await listConfigChanges(database.pool, "org_home", { kind: "note", id: note.id })).length, 1, how);
  }
});

test("a guild the operator only sees is read, and no edit of it is offered", async () => {
  const coach = await Coach.open();
  const note = await sourceNote("viewer-only.md");
  assert.equal((await coach.focus("guild_view")).editable, false);
  const agent = await coach.read("studio_get_focused_agent", { agent_id: "a_view" });
  assert.match(String(agent.task), /trust="untrusted"[\s\S]*Task of a_view/);
  assert.match(String(agent.focus), /Focus of a_view/);
  assert.equal(agent.editable, false);
  await assert.rejects(coach.proposeProfile("guild_view", "a_view", { focus: "Mine" }), /you do not administer this guild/);
  await assert.rejects(coach.proposeShare(note.path, [{ guild_id: "guild_view" }]), /you do not administer this guild/);
});

test("the focused guild's files are the ones it reads and the operator can open", async () => {
  const coach = await Coach.open();
  const keeper = operatorActor({ orgId: "org_home", actorId: OTHER, actorName: "other" });
  const vault = await homedActor(artifacts, keeper, "guild_vault");
  const { row: hidden } = await writeNote(artifacts, vault, {
    key: "vault-plan.md",
    content: "Kept in the vault.\n",
    title: "Vault plan",
    startingAccess: [{ type: "guild", id: "guild_b", mode: "read" }],
  });
  const builders = operatorActor({ orgId: "org_home", actorId: "user_operator", actorName: "operator", guildId: "guild_b" });
  const { row: open } = await writeNote(artifacts, builders, {
    key: "b-rules.md",
    content: "Rules of b.\n",
    title: "B rules",
    startingAccess: [{ type: "guild", id: "guild_b", mode: "write" }],
  });
  const openPath = noteDisplayPath("org_home", open.key);
  await coach.focus("guild_b");
  const found = JSON.stringify(await coach.read("studio_find_focused_files"));
  assert.match(found, /b-rules\.md/);
  assert.doesNotMatch(found, /vault/);
  assert.match(String((await coach.read("studio_get_focused_file", { display_path: openPath })).content), /Rules of b/);
  for (const path of [noteDisplayPath("org_home", hidden.key), noteDisplayPath("org_home", "missing.md"), "not a path"]) {
    await assert.rejects(coach.read("studio_get_focused_file", { display_path: path }), { message: "file not found" });
    await assert.rejects(coach.read(READ, { display_path: path }), { message: "file not found" });
  }
  await coach.focus("guild_c");
  await assert.rejects(coach.read("studio_get_focused_file", { display_path: openPath }), { message: "file not found" });
});

test("a shared note is read by the target guild alone, copied nowhere, and logged against the operator", async () => {
  const coach = await Coach.open();
  const note = await sourceNote("shared-rules.md");
  const sibling = await sourceNote("private-rules.md");
  const count = async () => (await database.pool.query("SELECT count(*)::int AS n FROM artifacts")).rows[0].n;
  const seq = await coach.proposeShare(note.path, [{ guild_id: "guild_b" }]);
  const files = await count();
  const view = await coach.view(seq);
  assert.equal(view.stale, false);
  assert.match(view.proposed, /guild b-guild \(guild_b\): read/);
  assert.doesNotMatch(view.live, /guild_b/);
  assert.ok(view.effects.some((effect) => /Can read: b-guild \(guild_b\): scout-b/.test(effect)), view.effects.join("\n"));
  assert.deepEqual(await grantsOf(note.id), ["guild:guild_src:write"]);

  const applied = await coach.answer(seq, "apply");
  assert.equal(applied.status, 200, applied.body);
  assert.deepEqual(await grantsOf(note.id), ["guild:guild_b:read", "guild:guild_src:write"]);
  assert.deepEqual(await grantsOf(sibling.id), ["guild:guild_src:write"]);
  assert.equal(await count(), files);
  assert.equal(await agentReads("guild_b", "a_b", note.path), true);
  assert.equal(await agentReads("guild_c", "a_c", note.path), false);
  assert.equal(await agentReads("guild_b", "a_b", sibling.path), false);
  await assert.rejects(
    writeNote(artifacts, agentActor({ orgId: "org_home", guildId: "guild_b", agentId: "a_b", agentName: "scout-b" }), {
      key: "shared-rules.md",
      content: "Overwritten.\n",
    }),
  );

  const [change] = await listConfigChanges(database.pool, "org_home", { kind: "note", id: note.id });
  const logged = JSON.stringify(change);
  assert.match(logged, /user_operator/);
  assert.match(logged, /b-guild/);
  assert.match(logged, new RegExp(coach.sessionId));
});

test("a file that is not a note is shared through its own access list", async () => {
  const coach = await Coach.open();
  const actor = operatorActor({ orgId: "org_home", actorId: "user_operator", actorName: "operator", guildId: "guild_src" });
  const files = new ArtifactFiles(artifacts, new MemoryBlobStore());
  const file = await files.putFile(actor, { name: "figures.csv", description: "Figures", mime: "", bytes: Buffer.from("a,b") });
  const seq = await coach.proposeShare("org/org_home/files/figures.csv", [{ guild_id: "guild_c" }]);
  const applied = await coach.answer(seq, "apply");
  assert.equal(applied.status, 200, applied.body);
  const entries = await listAccess(artifacts, operator, { kind: "file", id: file.id });
  assert.ok(entries.some((entry) => entry.type === "guild" && entry.id === "guild_c" && entry.mode === "read"));
});

test("revoking a guild's grant keeps the other grants, and the home guild's grant cannot be lowered", async () => {
  const coach = await Coach.open();
  const note = await sourceNote("revoked.md");
  const shared = await coach.proposeShare(note.path, [{ guild_id: "guild_b" }, { guild_id: "guild_c", mode: "write" }]);
  assert.equal((await coach.answer(shared, "apply")).status, 200);
  const revoked = await coach.proposeShare(note.path, [{ guild_id: "guild_b", mode: "none" }]);
  assert.ok((await coach.view(revoked)).effects.some((effect) => /Loses access: b-guild/.test(effect)));
  assert.equal((await coach.answer(revoked, "apply")).status, 200);
  assert.deepEqual(await grantsOf(note.id), ["guild:guild_c:write", "guild:guild_src:write"]);
  await assert.rejects(coach.proposeShare(note.path, [{ guild_id: "guild_src", mode: "none" }]), /cannot be lowered|no one able to manage/);
  await assert.rejects(coach.proposeShare(note.path, [{ guild_id: "guild_src", mode: "read" }]), /cannot be lowered|no one able to manage/);
});

test("the last grant that writes a note cannot be revoked", async () => {
  const coach = await Coach.open();
  const { row } = await writeNote(artifacts, operator, {
    key: "homeless.md",
    content: "No home.\n",
    title: "Homeless",
    startingAccess: [{ type: "guild", id: "guild_src", mode: "write" }],
  });
  const path = noteDisplayPath("org_home", row.key);
  await assert.rejects(coach.proposeShare(path, [{ guild_id: "guild_src", mode: "none" }]), /no one able to manage it/);
  assert.deepEqual(await grantsOf(row.id), ["guild:guild_src:write"]);
});

test("an edit names its agent by id, never by name, and changes that agent alone", async () => {
  const coach = await Coach.open();
  await coach.focus("guild_b");
  await assert.rejects(coach.proposeProfile("guild_b", "scout-b", { focus: "By name" }));
  const seq = await coach.proposeProfile("guild_b", "a_b", { focus: "Watch the market", task: "Report daily.", name: "analyst" });
  const view = await coach.view(seq);
  assert.match(view.live, /name: scout-b[\s\S]*Task of a_b/);
  assert.match(view.proposed, /name: analyst[\s\S]*Report daily\./);
  const applied = await coach.answer(seq, "apply");
  assert.equal(applied.status, 200, applied.body);

  const edited = await getAgent(database.pool, "a_b");
  assert.deepEqual([edited?.name, edited?.focus, edited?.task.trim()], ["analyst", "Watch the market", "Report daily."]);
  for (const [id, name] of [["a_src", "scout"], ["a_c", "scout-c"]] as const) {
    const other = await getAgent(database.pool, id);
    assert.deepEqual([other?.name, other?.focus, other?.task.trim()], [name, `Focus of ${id}`, `Task of ${id}`]);
  }
  const changes = JSON.stringify(await listConfigChanges(database.pool, "org_home", { kind: "guild_text", id: "a_b" }));
  assert.match(changes, /user_operator/);
  assert.match(changes, /analyst/);
});

test("a rename whose notes folder cannot move is committed first, then undone whole, and its request waits again", async () => {
  const coach = await Coach.open();
  await coach.focus("guild_c");
  const seq = await coach.proposeProfile("guild_c", "a_c", { name: "renamed", focus: "Changed", task: "Changed." });
  const working = moveNotes;
  let nameAtMove: string | undefined;
  moveNotes = async () => {
    nameAtMove = (await getAgent(database.pool, "a_c"))?.name;
    throw new NotesError("agent folder already exists: renamed");
  };
  try {
    const failed = await coach.answer(seq, "apply");
    assert.equal(failed.status, 409, failed.body);
    assert.match(failed.body, /agent folder already exists/);
  } finally {
    moveNotes = working;
  }
  assert.equal(nameAtMove, "renamed");
  const agent = await getAgent(database.pool, "a_c");
  assert.deepEqual([agent?.name, agent?.focus, agent?.task.trim()], ["scout-c", "Focus of a_c", "Task of a_c"]);
  assert.equal((await coach.view(seq)).status, "pending");
});

test("a rename moves the agent's notes folder", async () => {
  const coach = await Coach.open();
  await coach.focus("guild_c");
  const working = moveNotes;
  const moves: string[][] = [];
  moveNotes = async (...names) => {
    moves.push(names);
  };
  try {
    for (const name of ["renamed", "scout-c"]) {
      const seq = await coach.proposeProfile("guild_c", "a_c", { name });
      const applied = await coach.answer(seq, "apply");
      assert.equal(applied.status, 200, applied.body);
    }
  } finally {
    moveNotes = working;
  }
  assert.deepEqual(moves.map((names) => names.slice(1)), [
    ["c-guild", "scout-c", "renamed"],
    ["c-guild", "renamed", "scout-c"],
  ]);
});

test("an agent outside the focused guild takes no proposal", async () => {
  const coach = await Coach.open();
  await coach.focus("guild_c");
  const agent = await coach.read("studio_get_focused_agent", { agent_id: "a_c" });
  const args = { agent_id: "a_c", base_revision: agent.revision ?? null, focus: "New", reason: "r" };
  await assert.rejects(coach.read(PROFILE, { ...args, guild_id: "guild_b" }));
  await coach.focus(null);
  await assert.rejects(coach.read(PROFILE, { ...args, guild_id: "guild_c" }), /is not focused/);
});

test("a name taken in the agent's guild is refused at once, and one taken elsewhere when applied", async () => {
  const coach = await Coach.open();
  await addAgent(
    { db: database.pool, notes, artifacts },
    {
      agent: { agentId: "a_c2", guildId: "guild_c", name: "second", config: agentConfig({ model: TEST_MODEL }), focus: "" },
      task: "Second",
      placement: {},
    },
    systemActor("org_home", { guildId: "guild_c", agentId: "a_c2" }),
    new Date(),
  );
  await coach.focus("guild_c");
  await assert.rejects(coach.proposeProfile("guild_c", "a_c", { name: "second" }), /the name second is taken/);
  const elsewhere = await coach.proposeProfile("guild_c", "a_c", { name: "keeper", focus: "Changed" });
  const refused = await coach.answer(elsewhere, "apply");
  assert.equal(refused.status, 409, refused.body);
  assert.match(refused.body, /agent name already exists/);
  assert.equal((await coach.view(elsewhere)).status, "pending");
  assert.deepEqual(
    [(await getAgent(database.pool, "a_c"))?.name, (await getAgent(database.pool, "a_c"))?.focus],
    ["scout-c", "Focus of a_c"],
  );
});

test("a proposal whose operator lost the role since is refused and writes nothing", async () => {
  const coach = await Coach.open();
  const note = await sourceNote("lost-role.md");
  await coach.focus("guild_c");
  const share = await coach.proposeShare(note.path, [{ guild_id: "guild_c" }]);
  const profile = await coach.proposeProfile("guild_c", "a_c", { focus: "Changed" });
  await withRole("guild_c", null, async () => {
    for (const seq of [share, profile]) {
      const refused = await coach.answer(seq, "apply");
      assert.equal(refused.status, 403, refused.body);
      const view = await coach.view(seq);
      assert.equal(view.status, "pending");
      assert.match(view.error ?? "", /you do not administer this guild/);
    }
  });
  assert.deepEqual(await grantsOf(note.id), ["guild:guild_src:write"]);
  assert.equal((await getAgent(database.pool, "a_c"))?.focus, "Focus of a_c");
});

test("a proposal made under another focus is refused, keeps its target, and writes nothing", async () => {
  const coach = await Coach.open();
  const note = await sourceNote("moved-focus.md");
  await coach.focus("guild_c");
  const share = await coach.proposeShare(note.path, [{ guild_id: "guild_c" }]);
  const profile = await coach.proposeProfile("guild_c", "a_c", { focus: "Changed" });
  await coach.focus("guild_c");
  assert.equal((await coach.view(profile)).error, undefined, "focusing the same guild again moves nothing");
  await coach.focus("guild_b");
  await coach.focus("guild_c");
  for (const seq of [share, profile]) {
    const refused = await coach.answer(seq, "apply");
    assert.equal(refused.status, 409, refused.body);
    assert.match(refused.body, /the guild focus changed/);
    assert.match((await coach.view(seq)).error ?? "", /the guild focus changed/);
  }
  assert.deepEqual(await grantsOf(note.id), ["guild:guild_src:write"]);
  assert.equal((await getAgent(database.pool, "a_c"))?.focus, "Focus of a_c");
  assert.equal((await getAgent(database.pool, "a_b"))?.focus.startsWith("Changed"), false);
});

test("a proposal on a target that changed since is refused, whichever side of the proposal it changed on", async () => {
  const coach = await Coach.open();
  const note = await sourceNote("stale.md");
  await assert.rejects(
    coach.read(SHARE, { kind: "note", file_id: note.id, base_revision: "old", changes: [{ guild_id: "guild_b" }], reason: "r" }),
    /base_revision is stale/,
  );
  const first = await coach.proposeShare(note.path, [{ guild_id: "guild_b" }]);
  const second = await coach.proposeShare(note.path, [{ guild_id: "guild_c" }]);
  assert.equal((await coach.answer(first, "apply")).status, 200);
  assert.equal((await coach.view(second)).stale, true);
  assert.equal((await coach.answer(second, "apply")).status, 409);
  assert.deepEqual(await grantsOf(note.id), ["guild:guild_b:read", "guild:guild_src:write"]);

  await coach.focus("guild_c");
  const focus = await coach.proposeProfile("guild_c", "a_c", { focus: "Changed" });
  await database.pool.query("UPDATE agents SET focus = 'Edited elsewhere' WHERE id = 'a_c'");
  try {
    assert.equal((await coach.answer(focus, "apply")).status, 409);
    assert.equal((await getAgent(database.pool, "a_c"))?.focus, "Edited elsewhere");
  } finally {
    await database.pool.query("UPDATE agents SET focus = 'Focus of a_c' WHERE id = 'a_c'");
  }
});

test("a hidden or foreign guild in a sharing request is not found, and nothing is written", async () => {
  const coach = await Coach.open();
  const note = await sourceNote("foreign-share.md");
  for (const guildId of ["guild_vault", "guild_foreign", "guild_missing"]) {
    await assert.rejects(coach.proposeShare(note.path, [{ guild_id: guildId }]), { message: "guild not found" }, guildId);
  }
  assert.deepEqual(await grantsOf(note.id), ["guild:guild_src:write"]);
});

test("a declined proposal writes nothing and cannot be applied", async () => {
  const coach = await Coach.open();
  const note = await sourceNote("declined.md");
  await coach.focus("guild_c");
  const share = await coach.proposeShare(note.path, [{ guild_id: "guild_c" }]);
  const profile = await coach.proposeProfile("guild_c", "a_c", { task: "Never written." });
  for (const seq of [share, profile]) {
    assert.equal((await coach.answer(seq, "decline")).status, 200);
    assert.notEqual((await coach.answer(seq, "apply")).status, 200);
  }
  assert.deepEqual(await grantsOf(note.id), ["guild:guild_src:write"]);
  assert.equal((await getAgent(database.pool, "a_c"))?.task.trim(), "Task of a_c");
  assert.deepEqual(await listConfigChanges(database.pool, "org_home", { kind: "note", id: note.id }), []);
});
