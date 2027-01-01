import type pg from "pg";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { agentActor, operatorActor } from "../../src/artifacts/actors.js";
import { grantAccess, listAccess, raiseAccess } from "../../src/artifacts/access-lists.js";
import { createCollection, getCollection } from "../../src/artifacts/collections.js";
import { embedGraph, unreachableMarker } from "../../src/artifacts/embeds.js";
import { listRevisions, memoryTimeline, writeMemory } from "../../src/artifacts/memory.js";
import {
  artifactAt,
  deleteByDisplayPath,
  notesNamed,
  readStateNotes,
  writeNote,
  writeNoteAt,
} from "../../src/artifacts/notes.js";
import { addRecord, listRecordsWithHint } from "../../src/artifacts/records.js";
import {
  applyCollectionStep,
  guildTable,
  guildTables,
  listGuildCollections,
} from "../../src/artifacts/guild-tables.js";
import { artifactStore, hashArtifactContent, rowDisplayPath, type ArtifactStore } from "../../src/artifacts/store.js";
import {
  agentPrompt,
  brokenPromptEmbeds,
  expandPromptText,
  publishAgentPrompt,
  promptEmbedRun,
  promptSnapshot,
  writeAgentPrompt,
} from "../../src/artifacts/prompt.js";
import { EMBED_BUDGET } from "../../src/artifacts/types.js";
import { addAgent } from "../../src/agents/service.js";
import { systemActor } from "../helpers/agents.js";
import { getAgent, listAgentPromptRevisions, type AgentRow } from "../../src/db/agents.js";
import type { Database } from "../../src/db/client.js";
import { insertGuild } from "../../src/db/guilds.js";
import { withTransaction } from "../../src/db/pg.js";
import { NotesStore } from "../../src/notes/store.js";
import { connect } from "../../src/seed/connect.js";
import { tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { agentConfig } from "../helpers/generation.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const dbName = uniqueDbName("agent_platform_artifact_service");
let database: Database;
let store: ArtifactStore;
let db: pg.Pool;

const ORG = "org_home";
const GUILD = "guild_svc";
const OTHER_GUILD = "guild_other";
const AGENT = "a_svc";
const operator = operatorActor({ orgId: ORG, actorId: "user_operator", actorName: "operator", guildId: GUILD });
const agent = agentActor({ orgId: ORG, guildId: GUILD, agentId: AGENT, agentName: "svc" });
const rulesPath = `org/${ORG}/rules.md`;
const guildWrite = [{ type: "guild" as const, id: GUILD, mode: "write" as const }];
const shutPath = `org/${ORG}/shut.md`;

before(async () => {
  database = await connect(await createIsolatedDatabase(dbName));
  db = database.pool;
  store = artifactStore(db, templatesRoot());
  await insertGuild(db, { guildId: GUILD, name: "svc", orgId: ORG, about: "" }, new Date());
  await insertGuild(db, { guildId: OTHER_GUILD, name: "other", orgId: ORG, about: "" }, new Date());
  await addAgent(
    { db, notes: new NotesStore(tempDir("guilds-svc-notes-"), templatesRoot()), artifacts: store },
    { agent: { agentId: AGENT, guildId: GUILD, name: "svc", config: agentConfig({ model: "openrouter/openai/gpt-5.6-luna" }) }, prompt: "", placement: {} },
    systemActor(ORG, { guildId: GUILD, agentId: AGENT }),
    new Date(),
  );
  await writeNote(store, operator, { key: "rules.md", content: "Cite sources.\n", startingAccess: guildWrite });
  const { row: shut } = await writeNote(store, operator, {
    key: "shut.md",
    content: "Not for agents.\n",
    startingAccess: [{ type: "org", id: ORG, mode: "read" }],
  });
  await grantAccess(store, operator, { kind: "note", id: shut.id }, { type: "agent", id: AGENT, mode: "none" });
});

after(async () => {
  await database.close();
  await dropIsolatedDatabase(dbName);
});

async function agentWithPrompt(prompt: string): Promise<AgentRow> {
  await writeAgentPrompt(db, operator, AGENT, { content: prompt });
  const row = await getAgent(db, AGENT);
  assert.ok(row);
  return row;
}

describe("artifact service", { concurrency: 1 }, () => {
  test("agentPrompt inlines the Prompt as the agent reads it and carries its stored Memory", async () => {
    await writeMemory(store, operator, AGENT, { content: "- keep it short\n", detail: "test" });
    const row = await agentWithPrompt(`Follow ![[${rulesPath}]] and ![[${shutPath}]]\n`);
    const prompt = await agentPrompt(store, row);
    assert.equal(prompt.text, row.prompt);
    assert.equal(prompt.version, row.prompt_version);
    assert.equal(prompt.hash, row.prompt_hash);
    assert.equal(prompt.displayPath, `org/${ORG}/agents/${AGENT}/prompt.md`);
    assert.equal(prompt.hasEmbeds, true);
    assert.deepEqual(prompt.expanded, {
      ok: true,
      text: `Follow <rules path="${rulesPath}">\nCite sources.\n</rules> and ${unreachableMarker(shutPath)}\n`,
    });
    assert.equal(prompt.memory?.content_text, "- keep it short\n");
    assert.equal(prompt.memoryText, "- keep it short\n");
  });

  test("agentPrompt reports a Prompt whose embeds pass the embed budget as not inlined", async () => {
    await writeNote(store, operator, { key: "large.md", content: "x".repeat(EMBED_BUDGET + 1), startingAccess: guildWrite });
    const row = await agentWithPrompt(`Read ![[org/${ORG}/large.md]]\n`);
    const prompt = await agentPrompt(store, row);
    assert.deepEqual(prompt.expanded, { ok: false, error: "embed budget exceeded" });
    assert.equal(prompt.text, row.prompt);
  });

  test("agentPrompt reads a Prompt without embeds as it is written", async () => {
    const row = await agentWithPrompt("Summarise the inbox.\n");
    const prompt = await agentPrompt(store, row);
    assert.equal(prompt.hasEmbeds, false);
    assert.deepEqual(prompt.expanded, { ok: true, text: "Summarise the inbox.\n" });
  });

  test("expandPromptText inlines a proposed text as the agent reads it and refuses one past the embed budget", async () => {
    const row = await agentWithPrompt("Summarise the inbox.\n");
    assert.equal(
      await expandPromptText(store, row, `Use ![[${shutPath}]]\n`),
      `Use ${unreachableMarker(shutPath)}\n`,
    );
    await assert.rejects(expandPromptText(store, row, `Read ![[org/${ORG}/large.md]]\n`), {
      name: "ArtifactError",
      message: "embed budget exceeded",
    });
  });

  test("publishAgentPrompt writes a draft built on the live version and keeps the text it replaces", async () => {
    const row = await agentWithPrompt("Summarise the inbox.\n");
    const result = await withTransaction(db, (tx) =>
      publishAgentPrompt(tx, operator, AGENT, { content: "Summarise the inbox daily.\n", baseVersion: row.prompt_version }),
    );
    assert.ok(result.outcome === "published");
    assert.equal(result.prompt.version, row.prompt_version + 1);
    assert.equal(result.prompt.content_text, "Summarise the inbox daily.\n");
    const revisions = await listAgentPromptRevisions(db, ORG, AGENT);
    assert.equal(revisions[0]?.content, "Summarise the inbox.\n");
  });

  test("publishAgentPrompt writes nothing when the Prompt moved on from the draft's version", async () => {
    const row = await agentWithPrompt("Summarise the inbox.\n");
    const result = await withTransaction(db, (tx) =>
      publishAgentPrompt(tx, operator, AGENT, { content: "Something else.\n", baseVersion: row.prompt_version - 1 }),
    );
    assert.deepEqual(result, { outcome: "conflict" });
    assert.equal((await getAgent(db, AGENT))?.prompt, "Summarise the inbox.\n");
  });

  test("publishAgentPrompt writes nothing when the draft's text is the Prompt's", async () => {
    const row = await agentWithPrompt("Summarise the inbox.\n");
    const result = await withTransaction(db, (tx) =>
      publishAgentPrompt(tx, operator, AGENT, { content: "Summarise the inbox.\n", baseVersion: row.prompt_version }),
    );
    assert.deepEqual(result, { outcome: "unchanged" });
    assert.equal((await getAgent(db, AGENT))?.prompt_version, row.prompt_version);
  });

  test("publishAgentPrompt answers missing for an agent without a Prompt", async () => {
    const result = await withTransaction(db, (tx) =>
      publishAgentPrompt(tx, operator, "a_absent", { content: "Hello.\n", baseVersion: 1 }),
    );
    assert.deepEqual(result, { outcome: "missing" });
  });

  test("promptSnapshot keeps the notes and collections the agent reads, with the Prompt's version, hash and path", async () => {
    const papers = await createCollection(store, operator, { name: "papers", purpose: "reading list" });
    await grantAccess(store, operator, { kind: "collection", id: papers.id }, { type: "agent", id: AGENT, mode: "read" });
    const row = await agentWithPrompt(`Follow ![[${rulesPath}]], ![[${shutPath}]] and ![[${papers.display_path}]]\n`);
    const snapshot = await promptSnapshot(store, row);
    assert.equal(snapshot.version, row.prompt_version);
    assert.equal(snapshot.hash, row.prompt_hash);
    assert.equal(snapshot.display_path, `org/${ORG}/agents/${AGENT}/prompt.md`);
    assert.equal(snapshot.has_embeds, true);
    assert.deepEqual(snapshot.embeds.map((item) => item.display_path), [rulesPath]);
    assert.deepEqual(snapshot.collections, [papers.display_path]);
  });

  test("artifactAt reads a live row, a deleted one, and an archived Memory revision", async () => {
    const live = await artifactAt(store, operator, rulesPath);
    assert.equal(live.kind, "row");
    assert.equal(live.kind === "row" && live.deleted, false);
    assert.equal(live.kind === "row" ? live.row.content_text : null, "Cite sources.\n");

    const { row: gone } = await writeNote(store, operator, { key: "gone.md", content: "bye\n" });
    await deleteByDisplayPath(store, operator, rowDisplayPath(gone));
    const deleted = await artifactAt(store, operator, rowDisplayPath(gone));
    assert.equal(deleted.kind === "row" && deleted.deleted, true);

    await writeMemory(store, operator, AGENT, { content: "- replaced\n", detail: "test" });
    const [revision] = await listRevisions(store, operator, AGENT);
    assert.ok(revision);
    const archived = await artifactAt(store, operator, revision.display_path);
    assert.deepEqual(archived, { kind: "revision", content: revision.content, displayPath: revision.display_path });
  });

  test("artifactAt refuses a malformed path, a path outside the organisation, an absent artifact, and the archive to an agent", async () => {
    await assert.rejects(artifactAt(store, operator, "notes/rules.md"), { name: "ArtifactError", message: "unknown artifact path" });
    await assert.rejects(artifactAt(store, operator, "org/org_other/rules.md"), {
      name: "ArtifactError",
      message: "artifact is not in this organisation",
    });
    await assert.rejects(artifactAt(store, operator, `org/${ORG}/missing.md`), { name: "ArtifactError", message: "artifact not found" });
    const [revision] = await listRevisions(store, operator, AGENT);
    assert.ok(revision);
    await assert.rejects(artifactAt(store, agent, revision.display_path), { name: "ArtifactError", message: "unknown artifact path" });
    await assert.rejects(artifactAt(store, agent, shutPath), { name: "ArtifactError", message: "artifact not found" });
  });

  test("artifactAt gives a row's display path and its text, a record's as its JSON view", async () => {
    const note = await artifactAt(store, operator, rulesPath);
    assert.ok(note.kind === "row");
    assert.equal(note.href, rulesPath);
    assert.equal(note.text, "Cite sources.\n");

    await createCollection(store, operator, { name: "viewed", purpose: "Viewed", columns: [{ name: "title", type: "text", description: "title" }] });
    const { record } = await addRecord(store, operator, { collection: "viewed", body: { title: "First" } });
    const href = `org/${ORG}/collections/viewed/${String(record.id)}`;
    const view = await artifactAt(store, operator, href);
    assert.ok(view.kind === "row");
    assert.equal(view.href, href);
    assert.deepEqual(Object.keys(JSON.parse(view.text)).slice(0, 4), ["id", "collection", "display_path", "title"]);
    assert.equal(JSON.parse(view.text).title, "First");
    assert.match(view.text, /^\{\n {2}"id"/);
  });

  test("writeNoteAt rewrites a live note and says where it sits, and refuses a path that holds no note", async () => {
    const written = await writeNoteAt(store, operator, rulesPath, { content: "Cite sources twice.\n" });
    assert.equal(written.href, rulesPath);
    assert.equal(written.row.content_text, "Cite sources twice.\n");
    await assert.rejects(writeNoteAt(store, operator, `org/${ORG}/collections/viewed`, { content: "x" }), { name: "ArtifactError", message: "artifact not found" });
    await assert.rejects(writeNoteAt(store, operator, `org/${ORG}/absent.md`, { content: "x" }), { name: "ArtifactError", message: "artifact not found" });
    await writeNoteAt(store, operator, rulesPath, { content: "Cite sources.\n" });
  });

  test("writeNoteAt rewrites a note at the version it expects, keeping its title, and refuses one written since", async () => {
    const live = await writeNoteAt(store, operator, rulesPath, { content: "Cite sources.\n" });
    await assert.rejects(writeNoteAt(store, operator, rulesPath, { content: "x", expectedVersion: live.row.version - 1 }), {
      name: "ArtifactError",
      message: "version conflict",
    });
    const written = await writeNoteAt(store, operator, rulesPath, { content: "Cite sources.\n", expectedVersion: live.row.version });
    assert.equal(written.row.version, live.row.version + 1);
    assert.equal(written.row.title, live.row.title);
  });

  test("writeMemory says where the Memory sits", async () => {
    const written = await writeMemory(store, operator, AGENT, { content: "- noted\n", detail: "test" });
    assert.equal(written.href, `org/${ORG}/agents/${AGENT}/memory.md`);
    assert.equal(written.row.content_text, "- noted\n");
  });

  test("notesNamed finds the notes named by display path or file name, each with its access list", async () => {
    const found = await notesNamed(store, operator, new Set([rulesPath, "shut.md", "absent.md"]));
    assert.deepEqual(
      found.map((note) => [note.href, note.access.map((entry) => [entry.type, entry.id, entry.mode])]),
      [
        [rulesPath, [["guild", GUILD, "write"]]],
        [shutPath, [["org", ORG, "read"], ["agent", AGENT, "none"]]],
      ],
    );
    assert.deepEqual(await notesNamed(store, operator, new Set()), []);
  });

  test("readStateNotes reads the notes whose list names the guild, one of its agents, or the organisation, by file name, with their text", async () => {
    const { href: ownPath } = await writeNote(store, agent, { key: "own.md", content: "Mine.\n" });
    const { href: orgWide } = await writeNote(store, operator, { key: "org-wide.md", content: "Everyone's.\n" });
    const { href: elsewhere } = await writeNote(store, operator, {
      key: "elsewhere.md",
      content: "Not here.\n",
      startingAccess: [{ type: "guild", id: OTHER_GUILD, mode: "write" }],
    });
    const notes = await readStateNotes(store, operator, GUILD);
    const hrefs = notes.map((note) => note.href);
    assert.ok(hrefs.indexOf(ownPath) < hrefs.indexOf(rulesPath));
    assert.ok(hrefs.indexOf(rulesPath) < hrefs.indexOf(shutPath));
    assert.equal(notes.find((note) => note.href === ownPath)?.row.content_text, "Mine.\n");
    assert.equal(notes.find((note) => note.href === rulesPath)?.row.content_text, "Cite sources.\n");
    assert.ok(hrefs.includes(orgWide), "a note the organisation's row reaches is the guild's");
    assert.ok(!hrefs.includes(elsewhere), "a note only another guild's row reaches is not the guild's");
  });

  test("readStateNotes leaves out a note the reader cannot read", async () => {
    const hrefs = (await readStateNotes(store, agent, GUILD)).map((note) => note.href);
    assert.ok(hrefs.includes(rulesPath));
    assert.ok(!hrefs.includes(shutPath));
  });

  test("readStateNotes fails when reading a listed note fails for a reason other than the store refusing it", async () => {
    // The guild's listing runs first; every read after it fails.
    const listings = 1;
    let queries = 0;
    const failing = new Proxy(db, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (property !== "query") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (...args: unknown[]) => {
          queries += 1;
          return queries > listings ? Promise.reject(new Error("connection lost")) : Reflect.apply(value, target, args);
        };
      },
    });
    await assert.rejects(
      readStateNotes(artifactStore(failing, templatesRoot()), operator, GUILD),
      /connection lost/,
    );
  });

  test("guildTables lists the guild's own tables and the organisation's with counts and access lists, not another guild's own", async () => {
    await createCollection(store, operator, { name: "own-desk", purpose: "Own", guildId: GUILD });
    await createCollection(store, operator, { name: "other-desk", purpose: "Other", guildId: OTHER_GUILD });
    const tables = await guildTables(store, operator, GUILD);
    const names = tables.map((table) => table.collection.name);
    assert.ok(names.includes("own-desk"));
    assert.ok(names.includes("viewed"));
    assert.ok(!names.includes("other-desk"));
    const viewed = tables.find((table) => table.collection.name === "viewed");
    assert.equal(viewed?.collection.count, 1);
    assert.deepEqual(viewed?.access.map((entry) => [entry.type, entry.mode]), [["org", "read"]]);
    const own = tables.find((table) => table.collection.name === "own-desk");
    assert.deepEqual(own?.access.map((entry) => [entry.type, entry.id, entry.mode]), [["guild", GUILD, "write"]]);
  });

  test("listGuildCollections lists the guild's own collections and the organisation's, not another guild's own", async () => {
    const names = (await listGuildCollections(store, operator, GUILD)).map((collection) => collection.name);
    assert.ok(names.includes("own-desk"));
    assert.ok(names.includes("viewed"));
    assert.ok(!names.includes("other-desk"));
    const otherNames = (await listGuildCollections(store, operator, OTHER_GUILD)).map((collection) => collection.name);
    assert.ok(otherNames.includes("other-desk"));
    assert.ok(!otherNames.includes("own-desk"));
  });

  test("guildTable finds one of the guild's tables by name or id, and nothing for another guild's own or an unknown one", async () => {
    const byName = await guildTable(store, operator, GUILD, { name: "own-desk" });
    assert.equal(byName?.collection.name, "own-desk");
    assert.deepEqual(byName?.access.map((entry) => entry.type), ["guild"]);
    const byId = await guildTable(store, operator, GUILD, { id: String(byName?.collection.id) });
    assert.equal(byId?.collection.id, byName?.collection.id);
    assert.equal(await guildTable(store, operator, GUILD, { name: "other-desk" }), null);
    assert.equal(await guildTable(store, operator, GUILD, { name: "Not A Name" }), null);
    assert.equal(await guildTable(store, operator, GUILD, { id: "acol_missing" }), null);
  });

  test("raiseAccess writes only the rows that raise the guild and its writers, and never lowers a row", async () => {
    const table = await createCollection(store, operator, { name: "raised", purpose: "Raised" });
    const target = { kind: "collection" as const, id: table.id };
    await raiseAccess(store, operator, target, { guildId: GUILD, mode: "read", writerIds: [AGENT] });
    const rows = async () => (await listAccess(store, operator, target)).map((entry) => [entry.type, entry.id, entry.mode]);
    assert.deepEqual(await rows(), [["org", ORG, "read"], ["agent", AGENT, "write"]]);
    await raiseAccess(store, operator, target, { guildId: GUILD, mode: "write", writerIds: [AGENT] });
    assert.deepEqual(await rows(), [["org", ORG, "read"], ["guild", GUILD, "write"], ["agent", AGENT, "write"]]);
    await raiseAccess(store, operator, target, { guildId: GUILD, mode: "read", writerIds: [] });
    assert.deepEqual(await rows(), [["org", ORG, "read"], ["guild", GUILD, "write"], ["agent", AGENT, "write"]]);
  });

  test("applyCollectionStep creates a table with its access rows, edits its definition and rows, and deletes it", async () => {
    await applyCollectionStep(store, operator, {
      action: "create",
      collection: { name: "stepped", purpose: "Stepped", columns: [], guildId: GUILD },
      access: [{ type: "agent", id: AGENT, mode: "read" }],
    });
    const created = await guildTable(store, operator, GUILD, { name: "stepped" });
    assert.ok(created);
    assert.deepEqual(created.access.map((entry) => [entry.type, entry.mode]), [["guild", "write"], ["agent", "read"]]);

    await applyCollectionStep(store, operator, {
      action: "edit",
      id: created.collection.id,
      changes: { purpose: "Stepped twice" },
      access: [{ type: "agent", id: AGENT, mode: null }],
    });
    const edited = await getCollection(store, operator, created.collection.id);
    assert.equal(edited.purpose, "Stepped twice");
    assert.deepEqual((await listAccess(store, operator, { kind: "collection", id: created.collection.id })).map((entry) => entry.type), ["guild"]);

    await applyCollectionStep(store, operator, { action: "edit", id: created.collection.id, changes: null, access: [] });
    assert.equal((await getCollection(store, operator, created.collection.id)).purpose, "Stepped twice");

    await applyCollectionStep(store, operator, { action: "delete", id: created.collection.id });
    assert.equal(await guildTable(store, operator, GUILD, { id: created.collection.id }), null);
  });

  test("listRecordsWithHint explains an empty narrowed listing, and only that one", async () => {
    const narrowed = await listRecordsWithHint(store, operator, { collection: "viewed", where: { title: "Absent" } });
    assert.deepEqual(narrowed.records, []);
    assert.match(String(narrowed.hint), /^No records in viewed where \{"title":"Absent"\}\. viewed holds 1 record;/);
    const plain = await listRecordsWithHint(store, operator, { collection: "viewed" });
    assert.equal(plain.total, 1);
    assert.equal(plain.hint, null);
    const found = await listRecordsWithHint(store, operator, { collection: "viewed", where: { title: "First" } });
    assert.equal(found.records.length, 1);
    assert.equal(found.hint, null);
  });

  test("writeNote writes the organisation's note at its key and says where the note sits", async () => {
    const written = await writeNote(store, agent, { key: " own.md ", content: "mine\n" });
    assert.equal(written.href, `org/${ORG}/own.md`);
    assert.equal(written.row.key, "own.md");
    assert.equal(written.row.agent_id, null);
  });

  test("promptEmbedRun walks the Prompt as the agent reads it and names the inlined embeds the agent cannot read", async () => {
    const row = await agentWithPrompt(`Follow ![[${rulesPath}]] and ![[${shutPath}]]\n`);
    const run = await promptEmbedRun(store, row);
    assert.deepEqual(run.steps, [
      { from: null, href: rulesPath, depth: 1, inlined: true },
      { from: null, href: shutPath, depth: 1, inlined: true },
    ]);
    assert.deepEqual([...run.unreachable], [shutPath]);
  });

  test("brokenPromptEmbeds lists the embeds of the Prompt the agent cannot read", async () => {
    const row = await agentWithPrompt(`Follow ![[${rulesPath}]], ![[${shutPath}]] and ![[org/${ORG}/missing.md]]\n`);
    assert.deepEqual(await brokenPromptEmbeds(store, row), [shutPath, `org/${ORG}/missing.md`]);
  });

  test("embedGraph reaches what the texts embed as the reader reads them, past what it holds, with the depth and budget a run inlines", async () => {
    const graph = await embedGraph(
      store,
      operator,
      [`![[${rulesPath}]] ![[${shutPath}]] ![[org/${ORG}/missing.md]]`],
      new Set([rulesPath]),
    );
    assert.deepEqual(
      graph.targets.map((target) => [target.href, target.kind === "note" ? target.text : null]),
      [[shutPath, "Not for agents.\n"]],
    );
    assert.deepEqual(graph.unresolved, [{ href: `org/${ORG}/missing.md`, reason: "not reachable" }]);
    assert.equal(graph.depth, 2);
    assert.equal(graph.budget, EMBED_BUDGET);
  });

  test("memoryTimeline lists the Memory's versions newest first with its path and live hash, the archive only to an operator", async () => {
    await writeMemory(store, operator, AGENT, { content: "- newest\n", detail: "test" });
    const revisions = await listRevisions(store, operator, AGENT);
    const timeline = await memoryTimeline(store, operator, AGENT);
    assert.equal(timeline.displayPath, `org/${ORG}/agents/${AGENT}/memory.md`);
    const live = await artifactAt(store, operator, timeline.displayPath);
    assert.ok(live.kind === "row");
    assert.equal(timeline.live?.version, live.row.version);
    assert.equal(timeline.live?.contentHash, hashArtifactContent("- newest\n"));
    assert.equal(timeline.entries.length, revisions.length + 1);
    assert.equal(timeline.entries[0]?.revision_id, null);
    assert.equal(timeline.entries[0]?.content, "- newest\n");
    const asAgent = await memoryTimeline(store, agent, AGENT);
    assert.deepEqual(
      asAgent.entries.map((entry) => entry.content),
      ["- newest\n"],
    );
  });
});
