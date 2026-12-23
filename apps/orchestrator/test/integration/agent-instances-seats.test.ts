import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import type { Database } from "../../src/db/client.js";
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
import { eraseRepositoryTokens, gitTokensPath } from "../../src/coding/git.js";
import { agentSeat } from "../../src/generation/machines.js";
import { agentHome } from "../../src/lib/agent-file.js";
import { primaryInstanceId, type InstanceId } from "../../src/lib/instance-ids.js";
import { layOutAgentHomes } from "../../src/machines/layout.js";
import { agentDirectory } from "../../src/machines/index.js";
import { agentRunDir, prepareWorkspace, seatEnvironment } from "../../src/sandbox/index.js";
import { keptFolders, planWorkspaceSweep } from "../../src/sandbox/sweep.js";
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
let second: InstanceId;
let machineId: string;

before(async () => {
  database = await connect(await createIsolatedDatabase(dbName));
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
