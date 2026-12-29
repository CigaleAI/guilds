import assert from "node:assert/strict";
import { test } from "node:test";
import { listAccess } from "../../src/artifacts/access-lists.js";
import { agentActor, operatorActor } from "../../src/artifacts/actors.js";
import { ArtifactError } from "../../src/artifacts/errors.js";
import { getByDisplayPath, writeNote, type DisplayPathRead } from "../../src/artifacts/notes.js";
import { noteDisplayPath } from "../../src/artifacts/paths.js";
import { ArtifactFiles } from "../../src/artifacts/files.js";
import { homedActor } from "../../src/artifacts/store.js";
import { listConfigChanges } from "../../src/db/config-changes.js";
import { MemoryBlobStore } from "../../src/lib/blob-store.js";
import {
  Coach,
  OTHER,
  READ,
  artifacts,
  database,
  grantsOf,
  operator,
  setupStudioCrossGuild,
  sourceNote,
} from "../helpers/studio-cross-guild.js";

// The notes and files of the focused guild, and sharing one of the source guild with another guild.

setupStudioCrossGuild("agent_platform_studio_cross_guild_files");

/** What the agent `agentId` of `guildId` reads at `path`. */
async function readAsAgent(guildId: string, agentId: string, path: string): Promise<DisplayPathRead> {
  const actor = agentActor({ orgId: "org_home", guildId, agentId, agentName: agentId });
  return getByDisplayPath(artifacts, actor, path);
}

/** Asserts that the note at `path` is not found by the agent `agentId` of `guildId`. */
async function assertAgentReadDenied(guildId: string, agentId: string, path: string): Promise<void> {
  await assert.rejects(readAsAgent(guildId, agentId, path), (error) => error instanceof ArtifactError && error.status === 404);
}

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
  assert.equal((await readAsAgent("guild_b", "a_b", note.path)).row?.id, note.id);
  await assertAgentReadDenied("guild_c", "a_c", note.path);
  await assertAgentReadDenied("guild_b", "a_b", sibling.path);
  await assert.rejects(
    writeNote(artifacts, agentActor({ orgId: "org_home", guildId: "guild_b", agentId: "a_b", agentName: "scout-b" }), {
      key: "shared-rules.md",
      content: "Overwritten.\n",
    }),
    (error) => error instanceof ArtifactError && error.status === 422 && error.message === "write not allowed",
  );
  assert.equal((await readAsAgent("guild_b", "a_b", note.path)).row?.content_text, "Text of shared-rules.md.\n");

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

test("a hidden or foreign guild in a sharing request is not found, and nothing is written", async () => {
  const coach = await Coach.open();
  const note = await sourceNote("foreign-share.md");
  for (const guildId of ["guild_vault", "guild_foreign", "guild_missing"]) {
    await assert.rejects(coach.proposeShare(note.path, [{ guild_id: guildId }]), { message: "guild not found" }, guildId);
  }
  assert.deepEqual(await grantsOf(note.id), ["guild:guild_src:write"]);
});
