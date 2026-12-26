import assert from "node:assert/strict";
import { test } from "node:test";
import { addAgent } from "../../src/agents/service.js";
import { getAgent } from "../../src/db/agents.js";
import { listConfigChanges } from "../../src/db/config-changes.js";
import { NotesError } from "../../src/notes/errors.js";
import { systemActor } from "../helpers/agents.js";
import { agentConfig } from "../helpers/generation.js";
import { TEST_MODEL } from "../helpers/models.js";
import {
  Coach,
  PROFILE,
  SHARE,
  artifacts,
  database,
  grantsOf,
  notes,
  replaceNotesMover,
  setupStudioCrossGuild,
  sourceNote,
  withRole,
} from "../helpers/studio-cross-guild.js";

// Proposals to edit an agent of the focused guild, and when one is refused.

setupStudioCrossGuild("agent_platform_studio_cross_guild_profiles");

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

test("a rename whose notes folder cannot move is committed first, then undone whole, and its waiting request reads stale and a fresh proposal applies", async () => {
  const coach = await Coach.open();
  await coach.focus("guild_c");
  const rename = { name: "renamed", focus: "Changed", task: "Changed." };
  const seq = await coach.proposeProfile("guild_c", "a_c", rename);
  let nameAtMove: string | undefined;
  const restoreMover = replaceNotesMover(async () => {
    nameAtMove = (await getAgent(database.pool, "a_c"))?.name;
    throw new NotesError("agent folder already exists: renamed");
  });
  try {
    const failed = await coach.answer(seq, "apply");
    assert.equal(failed.status, 409, failed.body);
    assert.match(failed.body, /agent folder already exists/);
  } finally {
    restoreMover();
  }
  assert.equal(nameAtMove, "renamed");
  const agent = await getAgent(database.pool, "a_c");
  assert.deepEqual([agent?.name, agent?.focus, agent?.task.trim()], ["scout-c", "Focus of a_c", "Task of a_c"]);
  const view = await coach.view(seq);
  assert.equal(view.status, "pending");
  assert.equal(view.stale, true);

  const retried = await coach.answer(seq, "apply");
  assert.equal(retried.status, 409, retried.body);
  assert.match(retried.body, /the live agent changed since this edit was proposed/);
  assert.deepEqual(await getAgent(database.pool, "a_c"), agent);

  const fresh = await coach.answer(await coach.proposeProfile("guild_c", "a_c", rename), "apply");
  assert.equal(fresh.status, 200, fresh.body);
  const renamed = await getAgent(database.pool, "a_c");
  assert.deepEqual([renamed?.name, renamed?.focus, renamed?.task.trim()], ["renamed", "Changed", "Changed."]);

  const original = { name: "scout-c", focus: "Focus of a_c", task: "Task of a_c" };
  const restored = await coach.answer(await coach.proposeProfile("guild_c", "a_c", original), "apply");
  assert.equal(restored.status, 200, restored.body);
});

test("a rename that left the Task alone and whose notes folder cannot move is undone, and the same request applies once the folder can move", async () => {
  const coach = await Coach.open();
  await coach.focus("guild_c");
  const agent = await getAgent(database.pool, "a_c");
  const seq = await coach.proposeProfile("guild_c", "a_c", { name: "renamed", focus: "Changed" });
  const restoreMover = replaceNotesMover(async () => {
    throw new NotesError("agent folder already exists: renamed");
  });
  try {
    const failed = await coach.answer(seq, "apply");
    assert.equal(failed.status, 409, failed.body);
    assert.match(failed.body, /agent folder already exists/);
  } finally {
    restoreMover();
  }
  const undone = await getAgent(database.pool, "a_c");
  assert.deepEqual([undone?.name, undone?.focus, undone?.task_version], ["scout-c", "Focus of a_c", agent?.task_version]);
  const view = await coach.view(seq);
  assert.equal(view.status, "pending");
  assert.equal(view.stale, false);

  const retried = await coach.answer(seq, "apply");
  assert.equal(retried.status, 200, retried.body);
  const renamed = await getAgent(database.pool, "a_c");
  assert.deepEqual([renamed?.name, renamed?.focus, renamed?.task.trim()], ["renamed", "Changed", "Task of a_c"]);

  const original = { name: "scout-c", focus: "Focus of a_c" };
  const restored = await coach.answer(await coach.proposeProfile("guild_c", "a_c", original), "apply");
  assert.equal(restored.status, 200, restored.body);
});

test("a rename moves the agent's notes folder", async () => {
  const coach = await Coach.open();
  await coach.focus("guild_c");
  const moves: string[][] = [];
  const restoreMover = replaceNotesMover(async (...names) => {
    moves.push(names);
  });
  try {
    for (const name of ["renamed", "scout-c"]) {
      const seq = await coach.proposeProfile("guild_c", "a_c", { name });
      const applied = await coach.answer(seq, "apply");
      assert.equal(applied.status, 200, applied.body);
    }
  } finally {
    restoreMover();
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
