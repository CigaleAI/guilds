import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import type { Database } from "../../src/db/client.js";
import type { Queryable } from "../../src/db/pg.js";
import { getAgent, listAgents, markHarnessLogin } from "../../src/db/agents.js";
import { InstanceNotReady } from "../../src/db/errors.js";
import { insertGuild } from "../../src/db/guilds.js";
import {
  insertInstance,
  newInstanceId,
  protectedHomes,
  setInstanceState,
  setInstanceWorkspaceMib,
} from "../../src/db/instances.js";
import { listMachines } from "../../src/db/machines.js";
import { createRun, getRun } from "../../src/db/runs.js";
import { eraseRepositoryTokens, gitTokensPath, RepositoryTokens } from "../../src/coding/git.js";
import type { PickedRepository } from "../../src/coding/repositories.js";
import { getUsage, incrementUsage, listUsageCounters } from "../../src/db/usage.js";
import { insertOrg } from "../../src/db/orgs.js";
import { CodingRuns } from "../../src/generation/coding.js";
import { agentSeat } from "../../src/generation/machines.js";
import { agentHome } from "../../src/lib/agent-file.js";
import { primaryInstanceId, type InstanceId } from "../../src/lib/instance-ids.js";
import { layOutAgentHomes } from "../../src/machines/layout.js";
import { agentDirectory } from "../../src/machines/index.js";
import { agentRunDir, prepareWorkspace, seatEnvironment } from "../../src/sandbox/index.js";
import { pendingCleanupIds } from "../../src/db/machine-cleanup.js";
import { listMachineIds } from "../../src/db/machines.js";
import { applyWorkspaceSweepLocked, HOME_OWNERSHIP_LOCK, keptFolders, planWorkspaceSweep, type SweepOwners } from "../../src/sandbox/sweep.js";
import { connect } from "../../src/seed/connect.js";
import { addTestAgent } from "../helpers/agents.js";
import { tempDir } from "../helpers/env.js";
import { agentConfig, runSnapshot } from "../helpers/generation.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// Phase 1 of agent instances: a second instance, made through the database layer, is a seat of its
// own (home, runtime folder, slot, logins, disk, runs) while the agent stays one logical agent.

const dbName = uniqueDbName("agent_platform_instance_seats");
const AGENT = "a_seats";
let database: Database;
let databaseUrl: string;
let second: InstanceId;
let machineId: string;

before(async () => {
  databaseUrl = await createIsolatedDatabase(dbName);
  database = await connect(databaseUrl);
  const now = new Date();
  await insertGuild(
    database.pool,
    { guildId: "guild_seats", name: "seats", orgId: "org_home" },
    now,
  );
  await addTestAgent(
    database.pool,
    "org_home",
    { agentId: AGENT, guildId: "guild_seats", name: "seated", config: agentConfig() },
    now,
  );
  const primary = await getAgent(database.pool, AGENT);
  assert.ok(primary);
  machineId = primary.machine_id;
  second = newInstanceId();
  await insertInstance(
    database.pool,
    {
      id: second,
      agentId: AGENT,
      ordinal: 2,
      machineId,
      machineSlot: primary.machine_slot + 7,
      state: "ready",
    },
    now,
  );
});

after(async () => {
  await database.close();
  await dropIsolatedDatabase(dbName);
});

function newRun(runId: string, instanceId: InstanceId) {
  return {
    runId,
    agentId: AGENT,
    instanceId,
    configSnapshot: runSnapshot(agentConfig()),
    systemContent: "system",
    taskContent: "task",
    userContent: null,
    systemPromptHash: "system",
    taskPromptHash: "task",
    memoryPromptHash: "memory",
  };
}

test("each instance is a seat of its own: home, runtime folder, ports, and git token file", async () => {
  const primary = await getAgent(database.pool, AGENT);
  const other = await getAgent(database.pool, AGENT, second);
  assert.ok(primary && other);
  assert.equal(primary.instance_id, AGENT);
  assert.deepEqual(
    [other.instance_id, other.instance_ordinal, other.machine_slot],
    [second, 2, primary.machine_slot + 7],
  );
  const [left, right] = [agentSeat(primary), agentSeat(other)];
  assert.equal(left.agentId, right.agentId, "both seats work for one agent");
  assert.equal(agentHome(right.instanceId), `/home/${second}`);
  assert.notEqual(seatEnvironment(left).HOME, seatEnvironment(right).HOME);
  assert.notEqual(seatEnvironment(left).PORT, seatEnvironment(right).PORT);
  assert.notEqual(agentRunDir(left.instanceId), agentRunDir(right.instanceId));
  assert.notEqual(gitTokensPath(left.instanceId), gitTokensPath(right.instanceId));
  assert.equal(
    await getAgent(database.pool, "a_other_agent", second),
    null,
    "no agent reads another's instance",
  );
});

test("one relative path holds each home's own content through a token erase, a restart's layout, and a sweep", async () => {
  const root = tempDir("guilds-instance-seats-");
  const homes = [primaryInstanceId(AGENT), second].map((id) =>
    prepareWorkspace(root, machineId, id),
  );
  homes.forEach((home, index) => {
    mkdirSync(path.join(home, "repos"), { recursive: true });
    writeFileSync(path.join(home, "repos", "notes.txt"), `seat ${index + 1}`);
  });
  // The git token files sit in each instance's runtime folder: erasing one leaves the other.
  const written = new Map<string, string>();
  const files = {
    writeFiles: async (entries: Array<{ path: string; data: string }>) => {
      for (const entry of entries) written.set(entry.path, entry.data);
    },
  };
  written.set(gitTokensPath(second), JSON.stringify({ repositories: { site: { token: "kept" } } }));
  await eraseRepositoryTokens(files as never, primaryInstanceId(AGENT));
  assert.match(written.get(gitTokensPath(second)) ?? "", /kept/);
  // A restart lays the homes out from the protected list and moves none of them.
  await layOutAgentHomes({
    placements: async () =>
      (await protectedHomes(database.pool))
        .filter((home) => home.reason === "instance")
        .map((home) => ({ machineId: home.machineId, agentId: home.folder })),
    workspaceRootFor: async () => root,
  });
  const machines = keptFolders([machineId], await protectedHomes(database.pool));
  assert.deepEqual(planWorkspaceSweep(root, machines, 0, new Date(Date.now() + 86_400_000)), []);
  assert.equal(
    readFileSync(
      path.join(agentDirectory(root, machineId, primaryInstanceId(AGENT)), "repos", "notes.txt"),
      "utf8",
    ),
    "seat 1",
  );
  assert.equal(
    readFileSync(path.join(agentDirectory(root, machineId, second), "repos", "notes.txt"), "utf8"),
    "seat 2",
  );
});

const sweepOwners: SweepOwners = async (db) => ({
  kept: keptFolders(await listMachineIds(db), await protectedHomes(db)),
  pending: await pendingCleanupIds(db),
});

/** An instance home on the seats machine, older than any cutoff the sweep tests use. */
function agedHome(root: string, folder: string): string {
  const home = path.join(root, machineId, folder);
  mkdirSync(path.join(home, "repos"), { recursive: true });
  const old = new Date(Date.now() - 30 * 86_400_000);
  utimesSync(home, old, old);
  return home;
}

async function insertThirdInstance(db: Queryable, id: InstanceId): Promise<void> {
  const primary = await getAgent(database.pool, AGENT);
  assert.ok(primary);
  await insertInstance(db, { id, agentId: AGENT, ordinal: 3, machineId, machineSlot: primary.machine_slot + 5, state: "ready" }, new Date());
}

test("a home that gains an owner after the sweep planned it survives the stale plan; a true orphan goes", async () => {
  const root = tempDir("guilds-instance-sweep-");
  const third = newInstanceId();
  const reclaimed = agedHome(root, third);
  const orphan = agedHome(root, "inst_gone");
  const plan = planWorkspaceSweep(root, (await sweepOwners(database.pool)).kept, 7);
  assert.deepEqual(plan.map((entry) => entry.path).sort(), [orphan, reclaimed].sort());
  // Between the plan and the deletion, the folder gets an owner.
  await insertThirdInstance(database.pool, third);
  try {
    const removed = await applyWorkspaceSweepLocked(plan, { pool: database.pool, owners: sweepOwners, ageDays: 7 });
    assert.deepEqual(removed, [orphan]);
    assert.ok(existsSync(path.join(reclaimed, "repos")));
    assert.equal(existsSync(orphan), false);
  } finally {
    await database.pool.query("DELETE FROM agent_instances WHERE id = $1", [third]);
  }
});

test("the sweep waits for an owner write in flight in another session, then keeps the folder it owns", async () => {
  const root = tempDir("guilds-instance-sweep-");
  const third = newInstanceId();
  const home = agedHome(root, third);
  const plan = planWorkspaceSweep(root, (await sweepOwners(database.pool)).kept, 7);
  assert.deepEqual(plan.map((entry) => entry.path), [home]);
  const writer = await database.pool.connect();
  try {
    await writer.query("BEGIN");
    await insertThirdInstance(writer, third);
    // The insert's trigger holds the ownership lock shared until commit, so the sweep blocks.
    let settled = false;
    const sweep = applyWorkspaceSweepLocked(plan, { pool: database.pool, owners: sweepOwners, ageDays: 7 }).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(settled, false);
    assert.ok(existsSync(home));
    await writer.query("COMMIT");
    assert.deepEqual(await sweep, []);
    assert.ok(existsSync(path.join(home, "repos")));
  } finally {
    writer.release();
    await database.pool.query("DELETE FROM agent_instances WHERE id = $1", [third]);
  }
});

test("starting a move holds the ownership lock shared until it commits", async () => {
  const writer = await database.pool.connect();
  try {
    await writer.query("BEGIN");
    await writer.query(
      `INSERT INTO agent_moves (agent_id, from_machine_id, to_machine_id, worker, created_at) VALUES ($1, $2, $2, '{}', now())`,
      [AGENT, machineId],
    );
    const held = await database.pool.query<{ mode: string }>(
      "SELECT mode FROM pg_locks WHERE locktype = 'advisory' AND objid = $1 AND granted",
      [HOME_OWNERSHIP_LOCK],
    );
    assert.deepEqual(held.rows.map((row) => row.mode), ["ShareLock"]);
    // The sweeper's exclusive lock cannot be taken while the move's write is open.
    const tried = await database.pool.query<{ got: boolean }>("SELECT pg_try_advisory_lock($1) AS got", [HOME_OWNERSHIP_LOCK]);
    assert.equal(tried.rows[0]?.got, false);
  } finally {
    await writer.query("ROLLBACK");
    writer.release();
  }
});

test("logins and disk are recorded per instance; the agent shows its primary's logins and the summed disk", async () => {
  await markHarnessLogin(
    database.pool,
    second,
    { harness: "claude-code", account: "two@example.test" },
    new Date(),
  );
  await setInstanceWorkspaceMib(database.pool, primaryInstanceId(AGENT), 40);
  await setInstanceWorkspaceMib(database.pool, second, 2);
  const primary = await getAgent(database.pool, AGENT);
  const other = await getAgent(database.pool, AGENT, second);
  assert.deepEqual(primary?.harness_logins, {});
  assert.equal(other?.harness_logins["claude-code"]?.account, "two@example.test");
  assert.deepEqual(
    [primary?.workspace_mib, primary?.instance_workspace_mib, other?.instance_workspace_mib],
    [42, 40, 2],
  );
});

test("a run names its instance and ordinal; an instance that is not ready takes none", async () => {
  await createRun(database.pool, newRun("r_seat_two", second), new Date());
  const run = await getRun(database.pool, "r_seat_two");
  assert.deepEqual([run?.instance_id, run?.instance_ordinal], [second, 2]);
  await setInstanceState(database.pool, second, "removing");
  await assert.rejects(
    createRun(database.pool, newRun("r_seat_refused", second), new Date()),
    InstanceNotReady,
  );
  await setInstanceState(database.pool, second, "ready");
  assert.equal(await getRun(database.pool, "r_seat_refused"), null);
});

test("lists, machines, and the group cursor see one logical agent", async () => {
  const listed = (await listAgents(database.pool, "guild_seats")).filter(
    (agent) => agent.id === AGENT,
  );
  assert.equal(listed.length, 1);
  const machine = (await listMachines(database.pool, "org_home")).find(
    (row) => row.id === machineId,
  );
  assert.equal(machine?.agents?.filter((agent) => agent.id === AGENT).length, 1);
  const cursors = await database.pool.query(
    "SELECT group_chat_delivered_through FROM agents WHERE id = $1",
    [AGENT],
  );
  assert.equal(cursors.rowCount, 1);
});

test("a token refresh and a cancelled generation's cleanup on one instance leave the other's tokens and home", async () => {
  const root = tempDir("guilds-instance-tokens-");
  const homes = [primaryInstanceId(AGENT), second].map((id) =>
    prepareWorkspace(root, machineId, id),
  );
  homes.forEach((home, index) => writeFileSync(path.join(home, "notes.txt"), `seat ${index + 1}`));
  const written = new Map<string, string>();
  const files = {
    writeFiles: async (entries: Array<{ path: string; data: string }>) => {
      for (const entry of entries) written.set(entry.path, entry.data);
    },
  };
  let minted = 0;
  const expiring = () => new Date(Date.now() + 60_000).toISOString();
  const provider = {
    mint: async (rows: PickedRepository[]) => {
      minted += 1;
      return new Map(
        rows.map((row) => [row.name, { token: `tok_${minted}`, expires_at: expiring() }]),
      );
    },
  };
  const repositories = [{ name: "site", provider: "github" }] as PickedRepository[];
  const tokensOf = () =>
    new RepositoryTokens({ github: provider, access_token: provider } as never, repositories);
  const [left, right] = [tokensOf(), tokensOf()];
  await left.mint();
  await left.write(files as never, primaryInstanceId(AGENT));
  await right.mint();
  await right.write(files as never, second);
  // The primary's token is about to expire: its run mints and writes a new one, the second keeps its own.
  assert.ok(left.needsRefresh());
  await left.mint();
  await left.write(files as never, primaryInstanceId(AGENT));
  const tokenIn = (instanceId: InstanceId) =>
    (
      JSON.parse(written.get(gitTokensPath(instanceId)) ?? "{}") as {
        repositories: Record<string, { token: string }>;
      }
    ).repositories.site?.token;
  assert.deepEqual([tokenIn(primaryInstanceId(AGENT)), tokenIn(second)], ["tok_3", "tok_2"]);
  // A cancelled generation on the second instance ends: its cleanup empties its own tokens alone.
  const other = await getAgent(database.pool, AGENT, second);
  assert.ok(other);
  await new CodingRuns({} as never).releaseRepositories(other, { files } as never, ["site"]);
  assert.deepEqual([tokenIn(primaryInstanceId(AGENT)), tokenIn(second)], ["tok_3", undefined]);
  homes.forEach((home, index) =>
    assert.equal(readFileSync(path.join(home, "notes.txt"), "utf8"), `seat ${index + 1}`),
  );
});

test("after a restart the second instance reads back with its own seat and home", async () => {
  const restarted = await connect(databaseUrl);
  try {
    const other = await getAgent(restarted.pool, AGENT, second);
    assert.deepEqual([other?.instance_id, other?.instance_ordinal], [second, 2]);
    assert.equal(agentSeat(other!).instanceId, second);
    const homes = await protectedHomes(restarted.pool);
    assert.ok(homes.some((home) => home.folder === second && home.reason === "instance"));
  } finally {
    await restarted.close();
  }
});

test("usage of a run on the second instance counts toward one logical agent", async () => {
  const client = await database.pool.connect();
  try {
    const before = Number((await getUsage(database.pool, "agent", AGENT))?.input_tokens ?? 0);
    await incrementUsage(
      client,
      "r_seat_two",
      { usage: { input_tokens: 11, output_tokens: 3, cache_read_tokens: 0 }, cost_usd: 0.01 },
      new Date(),
    );
    assert.equal(
      Number((await getUsage(database.pool, "agent", AGENT))?.input_tokens),
      before + 11,
    );
  } finally {
    client.release();
  }
  const counters = await listUsageCounters(database.pool);
  assert.equal(
    counters.filter((row) => row.scope_id === second).length,
    0,
    "no counter is kept per instance",
  );
});

test("an organisation with agents is not deleted; once its guilds go, it leaves no instance", async () => {
  const now = new Date();
  const owner = await database.pool.query<{ id: string }>("SELECT id FROM users LIMIT 1");
  await insertOrg(
    database.pool,
    { orgId: "org_gone", name: "gone", slug: "gone", userId: owner.rows[0]!.id },
    now,
  );
  await insertGuild(database.pool, { guildId: "guild_gone", name: "gone", orgId: "org_gone" }, now);
  await addTestAgent(
    database.pool,
    "org_gone",
    { agentId: "a_gone", guildId: "guild_gone", name: "gone", config: agentConfig() },
    now,
  );
  const gone = await getAgent(database.pool, "a_gone");
  assert.ok(gone);
  await insertInstance(
    database.pool,
    {
      id: newInstanceId(),
      agentId: "a_gone",
      ordinal: 2,
      machineId: gone.machine_id,
      machineSlot: gone.machine_slot + 1,
      state: "ready",
    },
    now,
  );
  const instances = async () =>
    (await database.pool.query("SELECT 1 FROM agent_instances WHERE agent_id = 'a_gone'")).rowCount;
  // An organisation is deleted only once it has no guild (users.ts); one with agents is refused whole.
  await assert.rejects(
    database.pool.query("DELETE FROM orgs WHERE id = 'org_gone'"),
    /agents_org_id_fkey/,
  );
  assert.equal(await instances(), 2);
  await database.pool.query("DELETE FROM guilds WHERE org_id = 'org_gone'");
  await database.pool.query("DELETE FROM orgs WHERE id = 'org_gone'");
  assert.equal(await instances(), 0);
  assert.equal((await database.pool.query("SELECT 1 FROM agents WHERE id = 'a_gone'")).rowCount, 0);
  assert.equal((await database.pool.query("SELECT 1 FROM orgs WHERE id = 'org_gone'")).rowCount, 0);
});
