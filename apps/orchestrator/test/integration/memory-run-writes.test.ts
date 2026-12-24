import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import { agentActor, operatorActor } from "../../src/artifacts/actors.js";
import { readMemoryVersion, writeMemory, writeRunMemory, type RunMemoryResult } from "../../src/artifacts/memory.js";
import { artifactStore, type ArtifactStore } from "../../src/artifacts/store.js";
import { addAgent } from "../../src/agents/service.js";
import type { Database } from "../../src/db/client.js";
import { insertGuild } from "../../src/db/guilds.js";
import { createRun, getRun } from "../../src/db/runs.js";
import type { RunMetadata } from "../../src/db/schema/index.js";
import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import { NotesStore } from "../../src/notes/store.js";
import { connect } from "../../src/seed/connect.js";
import { systemActor } from "../helpers/agents.js";
import { tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { agentConfig, runSnapshot } from "../helpers/generation.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// Phase 3 of agent instances: instances share the agent's Memory, and a run's write is accepted
// only over the version its author saw.

const dbName = uniqueDbName("agent_platform_memory_run_writes");
const ORG = "org_home";
const GUILD = "guild_mem";
const AGENT = "a_mem";
let databaseUrl: string;
let database: Database;
let db: pg.Pool;
let store: ArtifactStore;
const operator = operatorActor({ orgId: ORG, actorId: "user_operator", actorName: "operator", guildId: GUILD });
const agent = agentActor({ orgId: ORG, guildId: GUILD, agentId: AGENT, agentName: "mem" });

before(async () => {
  databaseUrl = await createIsolatedDatabase(dbName);
  database = await connect(databaseUrl);
  db = database.pool;
  store = artifactStore(db, templatesRoot());
  await insertGuild(db, { guildId: GUILD, name: "mem", orgId: ORG, about: "" }, new Date());
  await addAgent(
    { db, notes: new NotesStore(tempDir("guilds-mem-notes-"), templatesRoot()), artifacts: store },
    { agent: { agentId: AGENT, guildId: GUILD, name: "mem", config: agentConfig() }, task: "", placement: {} },
    systemActor(ORG, { guildId: GUILD, agentId: AGENT }),
    new Date(),
  );
});

after(async () => {
  await database.close();
  await dropIsolatedDatabase(dbName);
});

/** A run of the agent that saw the live Memory version, or, with `seen` null, one created before versions were tracked. */
async function runThatSaw(runId: string, seen: number | null): Promise<void> {
  const runMetadata: RunMetadata = seen === null ? {} : { memory: { tracked: true, seen_version: seen } };
  await createRun(
    db,
    {
      runId,
      agentId: AGENT,
      instanceId: primaryInstanceId(AGENT),
      configSnapshot: runSnapshot(agentConfig()),
      systemContent: "system",
      taskContent: "task",
      userContent: null,
      systemPromptHash: "system",
      taskPromptHash: "task",
      memoryPromptHash: "memory-hash",
      runMetadata,
    },
    new Date(),
  );
}

async function write(runId: string, content: string, baseVersion?: number): Promise<RunMemoryResult> {
  return writeRunMemory(store, agent, AGENT, { content, detail: "test", runId, ...(baseVersion !== undefined ? { baseVersion } : {}) });
}

async function live(): Promise<{ version: number; content: string }> {
  return readMemoryVersion(store, operator, AGENT);
}

function refusedWith(result: RunMemoryResult): { version: number; content: string } {
  assert.ok("refused" in result, "the write was accepted");
  return result.refused;
}

async function memoryState(runId: string): Promise<RunMetadata["memory"]> {
  return (await getRun(db, runId))?.metadata?.memory;
}

describe("memory writes from runs", { concurrency: 1 }, () => {
  test("two stale writes from one reply are refused; the retry over the live version is accepted; after a third writer it is refused with the newer text", async () => {
    const start = (await live()).version;
    await runThatSaw("r_mem_one", start);
    await runThatSaw("r_mem_two", start);
    // The other instance writes first.
    assert.ok("written" in (await write("r_mem_two", "- from instance two\n")));
    const shown = refusedWith(await write("r_mem_one", "- first\n"));
    assert.deepEqual(shown, await live());
    assert.equal(shown.content, "- from instance two\n");
    // A second write queued in the same reply carries no base_version and is refused again.
    refusedWith(await write("r_mem_one", "- second\n"));
    assert.equal((await memoryState("r_mem_one"))?.conflict_version, shown.version);
    // A third writer lands before the retry: the retry names a stale version.
    await writeMemory(store, operator, AGENT, { content: "- from the operator\n", detail: "editor" });
    const newer = refusedWith(await write("r_mem_one", "- merged\n", shown.version));
    assert.equal(newer.content, "- from the operator\n");
    const accepted = await write("r_mem_one", "- merged again\n", newer.version);
    assert.ok("written" in accepted);
    assert.deepEqual(await live(), { version: accepted.written.row.version, content: "- merged again\n" });
    assert.deepEqual(await memoryState("r_mem_one"), { tracked: true, seen_version: accepted.written.row.version });
    // The run's next write, with no base_version, is over the version it made.
    assert.ok("written" in (await write("r_mem_one", "- and more\n")));
    assert.equal((await getRun(db, "r_mem_one"))?.memory_prompt_hash, "memory-hash");
  });

  test("a refusal survives a restart: after reconnecting, a write with no base_version is still refused", async () => {
    await runThatSaw("r_mem_restart", (await live()).version);
    await writeMemory(store, operator, AGENT, { content: "- operator again\n", detail: "editor" });
    const shown = refusedWith(await write("r_mem_restart", "- stale\n"));
    await database.close();
    database = await connect(databaseUrl);
    db = database.pool;
    store = artifactStore(db, templatesRoot());
    refusedWith(await write("r_mem_restart", "- stale after restart\n"));
    assert.ok("written" in (await write("r_mem_restart", "- merged\n", shown.version)));
  });

  test("a run created before versions were tracked is refused once, then accepted over an unchanged Memory, and refused again over a changed one", async () => {
    await runThatSaw("r_mem_legacy", null);
    const shown = refusedWith(await write("r_mem_legacy", "- legacy\n"));
    assert.deepEqual(shown, await live());
    assert.ok("written" in (await write("r_mem_legacy", "- legacy merged\n")));
    await runThatSaw("r_mem_legacy_two", null);
    refusedWith(await write("r_mem_legacy_two", "- legacy two\n"));
    await writeMemory(store, operator, AGENT, { content: "- moved on\n", detail: "editor" });
    refusedWith(await write("r_mem_legacy_two", "- legacy two again\n"));
  });

  test("a run's write of the live text changes no version", async () => {
    const before = await live();
    await runThatSaw("r_mem_same", before.version);
    const result = await write("r_mem_same", before.content);
    assert.ok("written" in result);
    assert.deepEqual(await live(), before);
    assert.equal(result.written.row.version, before.version);
  });
});
