import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import { grantAccess, raiseAccess, replaceAccess } from "../../src/artifacts/access-lists.js";
import type { ArtifactStore } from "../../src/artifacts/store.js";
import { listConfigChanges, type ConfigChangeView } from "../../src/db/config-changes.js";
import { Coach, artifacts, database, grantsOf, operator, setupStudioCrossGuild, sourceNote } from "../helpers/studio-cross-guild.js";

// Two writers of one item's access list at once, on two connections. One holds its transaction open
// until the database reports the other waiting on it.

setupStudioCrossGuild("agent_platform_studio_cross_guild_acl_race");

const POLL_MS = 10;
const WAIT_LIMIT_MS = 10_000;

/** Runs `work` in a transaction left open on a client of its own, which `work` commits; one it leaves open is rolled back. */
async function withOpenTransaction(work: (client: pg.PoolClient) => Promise<void>): Promise<void> {
  const client = await database.pool.connect();
  try {
    await client.query("BEGIN");
    await work(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

async function backendPid(client: pg.PoolClient): Promise<number> {
  const result = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  const [row] = result.rows;
  assert.ok(row);
  return row.pid;
}

/** The backend of this database that waits on a lock `holderPid` holds, once there is one. */
async function backendBlockedBy(holderPid: number): Promise<number> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (Date.now() < deadline) {
    const result = await database.pool.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))`,
      [holderPid],
    );
    const [row] = result.rows;
    if (row) {
      return row.pid;
    }
    await sleep(POLL_MS);
  }
  assert.fail(`no backend waited on ${holderPid} within ${WAIT_LIMIT_MS} ms`);
}

function storeOn(client: pg.PoolClient): ArtifactStore {
  return { ...artifacts, db: client };
}

/** The logged changes to a note's access list, newest first. */
async function changesOf(noteId: string): Promise<ConfigChangeView[]> {
  return listConfigChanges(database.pool, "org_home", { kind: "note", id: noteId });
}

test("a grant committed while Studio's apply waits makes the apply stale, and stays", async () => {
  const coach = await Coach.open();
  const note = await sourceNote("grant-first.md");
  const seq = await coach.proposeShare(note.path, [{ guild_id: "guild_b" }]);
  await withOpenTransaction(async (client) => {
    await grantAccess(storeOn(client), operator, { kind: "note", id: note.id }, { type: "guild", id: "guild_b", mode: "write" });
    const applying = coach.answer(seq, "apply");
    await backendBlockedBy(await backendPid(client));
    await client.query("COMMIT");
    const applied = await applying;
    assert.deepEqual(
      { status: applied.status, grants: await grantsOf(note.id) },
      { status: 409, grants: ["guild:guild_b:write", "guild:guild_src:write"] },
    );
    assert.match(applied.body, /the live file or its access changed since this edit was proposed/);
  });
  const changes = await changesOf(note.id);
  assert.deepEqual(
    changes.map(({ operation, studio }) => ({ operation, studio })),
    [{ operation: "create", studio: null }],
  );
  assert.match(changes[0]?.summary ?? "", /Gave guild b-guild read and write/);
  assert.equal((await coach.view(seq)).stale, true);
});

test("a grant made while Studio's apply is open waits for it, and is logged as an update of its row", async () => {
  const coach = await Coach.open();
  const note = await sourceNote("studio-first.md");
  const seq = await coach.proposeShare(note.path, [{ guild_id: "guild_b" }]);
  await withOpenTransaction(async (client) => {
    // The apply marks its request last, so holding the request's row keeps the apply open with its grant written.
    await client.query("SELECT 1 FROM studio_messages WHERE session_id = $1 AND seq = $2 FOR UPDATE", [coach.sessionId, seq]);
    const applying = coach.answer(seq, "apply");
    const studioPid = await backendBlockedBy(await backendPid(client));
    const granting = grantAccess(artifacts, operator, { kind: "note", id: note.id }, { type: "guild", id: "guild_b", mode: "write" });
    await backendBlockedBy(studioPid);
    await client.query("COMMIT");
    const applied = await applying;
    assert.equal(applied.status, 200, applied.body);
    await granting;
  });
  assert.deepEqual(await grantsOf(note.id), ["guild:guild_b:write", "guild:guild_src:write"]);
  assert.deepEqual(
    (await changesOf(note.id)).map(({ operation, studio }) => ({ operation, studio })),
    [
      { operation: "update", studio: null },
      { operation: "create", studio: { session_id: coach.sessionId, seq } },
    ],
  );
});

test("a replaced list removes a grant committed while the replacement waited", async () => {
  const note = await sourceNote("replaced.md");
  const target = { kind: "note", id: note.id } as const;
  await withOpenTransaction(async (client) => {
    await grantAccess(storeOn(client), operator, target, { type: "guild", id: "guild_b", mode: "write" });
    const replacing = replaceAccess(artifacts, operator, target, [{ type: "guild", id: "guild_src", mode: "write" }]);
    await backendBlockedBy(await backendPid(client));
    await client.query("COMMIT");
    await replacing;
  });
  assert.deepEqual(await grantsOf(note.id), ["guild:guild_src:write"]);
  assert.deepEqual((await changesOf(note.id)).map(({ operation }) => operation), ["delete", "create"]);
});

test("a raise leaves a higher grant committed while the raise waited", async () => {
  const note = await sourceNote("raised.md");
  const target = { kind: "note", id: note.id } as const;
  await withOpenTransaction(async (client) => {
    await grantAccess(storeOn(client), operator, target, { type: "guild", id: "guild_b", mode: "write" });
    const raising = raiseAccess(artifacts, operator, target, { guildId: "guild_b", mode: "read", writerIds: [] });
    await backendBlockedBy(await backendPid(client));
    await client.query("COMMIT");
    await raising;
  });
  assert.deepEqual(await grantsOf(note.id), ["guild:guild_b:write", "guild:guild_src:write"]);
});

test("more replacements of one list than the pool has connections all complete", async () => {
  const note = await sourceNote("crowded.md");
  const target = { kind: "note", id: note.id } as const;
  const writers = (database.pool.options.max ?? 0) + 1;
  await Promise.all(
    Array.from({ length: writers }, (_, index) =>
      replaceAccess(artifacts, operator, target, [
        { type: "guild", id: "guild_src", mode: "write" },
        { type: "guild", id: index % 2 ? "guild_b" : "guild_c", mode: "read" },
      ]),
    ),
  );
  assert.equal((await grantsOf(note.id)).length, 2);
});
