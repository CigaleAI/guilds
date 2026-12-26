import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { getAgent } from "../../src/db/agents.js";
import { listConfigChanges } from "../../src/db/config-changes.js";
import { listConversationMessages, updateConversationMessage } from "../../src/db/conversations.js";
import { getGuild, setGuildOperator } from "../../src/db/guilds.js";
import { withTransaction } from "../../src/db/pg.js";
import { getStudioSession } from "../../src/db/studio.js";
import { isObjectNode, type JsonObject } from "../../src/lib/json.js";
import { NotesError } from "../../src/notes/errors.js";
import { viewEditRequest } from "../../src/studio/edit-answers.js";
import { findEditRecord, markEdit } from "../../src/studio/edits.js";
import { userRow } from "../helpers/users.js";
import {
  AUTH,
  Coach,
  OTHER,
  PROFILE,
  app,
  database,
  grantsOf,
  replaceNotesMover,
  setupStudioCrossGuild,
  sourceNote,
  studio,
  withRole,
} from "../helpers/studio-cross-guild.js";

// The guild focus of a Studio session: what it reads, how it is lost, and the proposals bound to it.

setupStudioCrossGuild("agent_platform_studio_cross_guild_focus");

async function setVisibility(guildId: string, visibility: "org" | "private"): Promise<void> {
  await database.pool.query("UPDATE guilds SET visibility = $2 WHERE id = $1", [guildId, visibility]);
}

/** The guilds a `studio_list_guilds` result lists, each checked to carry its id, source flag, and operator role. */
function listedGuilds({ guilds }: JsonObject): Array<{ guild_id: string; source: boolean; operator_role: string }> {
  assert.ok(Array.isArray(guilds));
  return guilds.map((guild) => {
    assert.ok(isObjectNode(guild));
    const { guild_id, source, operator_role } = guild;
    assert.ok(typeof guild_id === "string");
    assert.ok(typeof source === "boolean");
    assert.ok(typeof operator_role === "string");
    return { guild_id, source, operator_role };
  });
}

test("the guild list holds every guild the operator sees with their role, and no hidden or foreign one", async () => {
  const coach = await Coach.open();
  const result = await coach.read("studio_list_guilds");
  assert.deepEqual(
    listedGuilds(result).map((guild) => [guild.guild_id, guild.source, guild.operator_role]).sort(),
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
    const guilds = listedGuilds(await coach.read("studio_list_guilds"));
    return new Map(guilds.map((guild) => [guild.guild_id, guild.operator_role]));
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
  const restoreMover = replaceNotesMover(async () => {
    await withHiddenGuildC(() => coach.reopen());
    throw new NotesError("agent folder already exists: renamed");
  });
  try {
    assert.equal((await coach.answer(seq, "apply")).status, 409);
  } finally {
    restoreMover();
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
