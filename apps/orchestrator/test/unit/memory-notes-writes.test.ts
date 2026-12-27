import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { RunMetadata } from "../../src/db/schema/index.js";
import { memoryTextVersion } from "../../src/memory/index.js";
import { NotesStore } from "../../src/notes/store.js";
import { memoryWrite } from "../../src/toolbox/memory.js";
import { tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { fakeToolboxDatabase, toolFixture, toolInvocation } from "../helpers/toolbox.js";

const WRITER = { source: "user_op", replacedBy: "user op (Files pane)" };

/** A notes folder with one agent whose Memory holds `text`, and the runs' metadata kept apart from the store, as the database keeps it. */
async function notesWorld(text: string): Promise<{ root: string; runs: Map<string, RunMetadata> }> {
  const root = path.join(tempDir("guilds-memory-notes-"), "notes");
  mkdirSync(root);
  const notes = new NotesStore(root, templatesRoot());
  await notes.createGuild("acme", "research");
  await notes.createAgent("acme", "research", "researcher");
  await notes.writeMemory("acme", "research", "researcher", text, WRITER);
  return { root, runs: new Map() };
}

/** A notes store over `root`, a fresh one each call, as after a restart. */
function storeAt(root: string): NotesStore {
  return new NotesStore(root, templatesRoot());
}

/** Calls `memory_write` from run `runId` on the notes path, with `args`. */
async function write(
  world: { root: string; runs: Map<string, RunMetadata> },
  runId: string,
  args: { content: string; base_version?: number },
): Promise<string> {
  const { runs } = world;
  const db = fakeToolboxDatabase({
    getRunMemoryState: async (id) => runs.get(id)?.memory ?? {},
    mergeRunMetadata: async (id, extra) => {
      runs.set(id, { ...runs.get(id), ...extra });
    },
  });
  const ctx = toolFixture({
    run_id: runId,
    agent_id: "a_1",
    guild_id: "g_1",
    sandbox: {} as never,
    secrets: {},
    org_slug: "acme",
    guild_name: "research",
    agent_name: "researcher",
    notes: storeAt(world.root),
    db,
  });
  return memoryWrite.handler(ctx.services, ctx.run, ctx.hooks, toolInvocation("memory_write", args));
}

function memoryFile(root: string): string {
  return path.join(root, "orgs", "acme", "guilds", "research", "agents", "researcher", "memory.md");
}

function archiveCount(root: string): number {
  return readdirSync(path.join(path.dirname(memoryFile(root)), "history-archive")).filter((name) => name.endsWith(".md")).length;
}

test("notes path: stale writes queued from one reply are both refused, and a retry over the live version is written", async () => {
  const world = await notesWorld("v1");
  world.runs.set("r_1", { memory: { tracked: true, seen_version: memoryTextVersion("v1") } });
  await storeAt(world.root).writeMemory("acme", "research", "researcher", "v2 by the operator", WRITER);

  const first = await write(world, "r_1", { content: "v1 plus run notes" });
  const second = await write(world, "r_1", { content: "v1 plus more run notes" });
  const live = memoryTextVersion("v2 by the operator");
  for (const refused of [first, second]) {
    assert.ok(refused.startsWith("memory_write refused"));
    assert.ok(refused.includes("v2 by the operator"));
    assert.ok(refused.endsWith(`base_version ${live}.`));
  }
  assert.equal(readFileSync(memoryFile(world.root), "utf8"), "v2 by the operator");
  assert.equal(world.runs.get("r_1")?.memory?.conflict_version, live);

  const merged = await write(world, "r_1", { content: "v2 by the operator\nrun notes", base_version: live });
  assert.ok(merged.startsWith("memory.md written"));
  assert.equal(readFileSync(memoryFile(world.root), "utf8"), "v2 by the operator\nrun notes");
  assert.deepEqual(world.runs.get("r_1")?.memory, { tracked: true, seen_version: memoryTextVersion("v2 by the operator\nrun notes") });

  const next = await write(world, "r_1", { content: "later notes" });
  assert.ok(next.startsWith("memory.md written"), "the run's own write is the version it saw");
});

test("notes path: after a third writer, a retry naming the refused version is refused with the newer text", async () => {
  const world = await notesWorld("v1");
  world.runs.set("r_1", { memory: { tracked: true, seen_version: memoryTextVersion("v1") } });
  await storeAt(world.root).writeMemory("acme", "research", "researcher", "v2", WRITER);
  assert.ok((await write(world, "r_1", { content: "mine" })).startsWith("memory_write refused"));
  await storeAt(world.root).writeMemory("acme", "research", "researcher", "v3 from another instance", WRITER);

  const retry = await write(world, "r_1", { content: "v2 merged", base_version: memoryTextVersion("v2") });
  assert.ok(retry.startsWith("memory_write refused"));
  assert.ok(retry.includes("v3 from another instance"));
  assert.equal(readFileSync(memoryFile(world.root), "utf8"), "v3 from another instance");
  assert.equal(world.runs.get("r_1")?.memory?.conflict_version, memoryTextVersion("v3 from another instance"));
});

test("notes path: a run that tracks no version is refused once, then written over an unchanged Memory", async () => {
  const world = await notesWorld("v1");
  const refused = await write(world, "r_old", { content: "old run notes" });
  assert.ok(refused.startsWith("memory_write refused"));
  assert.equal(readFileSync(memoryFile(world.root), "utf8"), "v1");
  const accepted = await write(world, "r_old", { content: "v1\nold run notes" });
  assert.ok(accepted.startsWith("memory.md written"));
  assert.equal(readFileSync(memoryFile(world.root), "utf8"), "v1\nold run notes");
});

test("notes path: a write of the live text archives nothing and keeps the version", async () => {
  const world = await notesWorld("v1");
  world.runs.set("r_1", { memory: { tracked: true, seen_version: memoryTextVersion("v1") } });
  const before = archiveCount(world.root);
  assert.equal(await write(world, "r_1", { content: "v1" }), "memory.md unchanged");
  assert.equal(archiveCount(world.root), before);
  assert.equal(world.runs.get("r_1")?.memory?.seen_version, memoryTextVersion("v1"));
});

test("a notes Memory's version follows its text alone, a hand edit included", () => {
  assert.equal(memoryTextVersion("same"), memoryTextVersion("same"));
  assert.notEqual(memoryTextVersion("same"), memoryTextVersion("same "));
  assert.ok(Number.isSafeInteger(memoryTextVersion("any text")));
});
