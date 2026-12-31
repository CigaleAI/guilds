import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { getAgent } from "../../src/db/agents.js";
import type { Database } from "../../src/db/client.js";
import { insertInstance, newInstanceId } from "../../src/db/instances.js";
import { listMessages } from "../../src/db/runs.js";
import type { RunMetadata } from "../../src/db/schema/index.js";
import type { Claim } from "../../src/generation/active-generations.js";
import { generationLive } from "../../src/generation/completion.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { sleep } from "../../src/lib/event.js";
import type { OrgLimits } from "../../src/policy/index.js";
import type { InstanceId } from "../../src/lib/instance-ids.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import type { RuntimeKey } from "../../src/sandbox/runtime.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { completionReply, deferred } from "../helpers/generation.js";
import { ExportSandboxes } from "../helpers/live.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { limitedPolicy } from "../helpers/policy.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

// A group delivery goes to any free instance of its agent, and waits only when none is available.

const OWNER = {
  "X-Guilds-User": "user_operator",
  "X-Guilds-Org": "org_home",
  "content-type": "application/json",
};

/** How long a delivery that must not start is given to start. */
const SETTLE_MS = 300;

/** How long a refused delivery is watched for repeated attempts. */
const RETRY_WATCH_MS = 1_000;

type Hold = ReturnType<typeof deferred<void>>;
type GroupRun = { id: string; instance_id: string; status: string; through_seq: number };
type Member = { guildId: string; agentId: string; name: string };

/** Instances whose containers stop only once `stopGate`, when set, opens. */
class GatedStops extends ExportSandboxes {
  stopGate: { reached: Hold; open: Hold } | null = null;

  override async destroy(key: RuntimeKey): Promise<void> {
    if (this.stopGate !== null) {
      this.stopGate.reached.resolve();
      await this.stopGate.open.promise;
    }
    return super.destroy(key);
  }
}

const dbName = uniqueDbName("agent_platform_instance_group_dispatch");
const previousStream = generationLive.streamCompletion;
/** The hold of each model call of the test under way, in the order the calls were made. */
let calls: Hold[] = [];
/** The agents whose `group.delivery.started` was published in the test under way, in order. */
let startedEvents: string[] = [];
/** The agents whose `group.delivery.finished` was published in the test under way, in order. */
let finishedEvents: string[] = [];
/** The plan's caps in the test under way; none by default. */
const caps: Partial<OrgLimits> = {};

let database: Database;
let app: FastifyInstance;
let loop: GenerationLoop;
let sandboxes: GatedStops;

before(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  generationLive.streamCompletion = async function* stream() {
    const hold = deferred<void>();
    calls.push(hold);
    await hold.promise;
    yield ["done", completionReply("done")];
  };
  database = await connect(await createIsolatedDatabase(dbName));
  await connectModelProvider(database.pool, "org_home", "deepinfra");
  const notes = new NotesStore(tempDir("guilds-group-dispatch-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const root = tempDir("guilds-group-dispatch-ws-");
  sandboxes = new GatedStops(root);
  loop = generationLoop(database.pool, {
    mcp: mcpPool(database.pool),
    notes,
    workspaceRoot: root,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes,
    artifacts: artifactStore(database.pool, notes.templates),
    policy: limitedPolicy(caps),
  });
  loop.groupChat.observe(async (_guildId, ...[event, data]) => {
    if (event === "group.delivery.started") startedEvents.push(data.agent_id);
    if (event === "group.delivery.finished") finishedEvents.push(data.agent_id);
  });
  app = await buildApp(database, {
    db: database.pool,
    notes,
    scripts: agentScripts(database.pool),
    schedules: agentSchedules(database.pool),
    generation: loop,
  });
});

afterEach(async () => {
  delete caps.maxConcurrentRuns;
  sandboxes.stopGate?.open.resolve();
  sandboxes.stopGate = null;
  await waitUntil("every run ends", async () => {
    for (const hold of calls) hold.resolve();
    const pending = await database.pool.query(
      "SELECT a.id FROM agents a JOIN guilds g ON g.id = a.guild_id WHERE a.group_chat_delivered_through < g.group_chat_seq",
    );
    return loop.generations.runIds().length === 0 && pending.rowCount === 0;
  });
  calls = [];
  startedEvents = [];
  finishedEvents = [];
});

after(async () => {
  await loop.close();
  generationLive.streamCompletion = previousStream;
  await app.close();
  await database.close();
  await dropIsolatedDatabase(dbName);
});

async function waitUntil(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await holds()) return;
    await sleep(25);
  }
  assert.fail(`timed out waiting until ${what}`);
}

/** An agent alone in a new guild, both created over HTTP. */
async function newMember(name: string): Promise<Member> {
  const guild = await app.inject({ method: "POST", url: "/api/guilds", headers: OWNER, payload: { name: `${name}-desk` } });
  assert.equal(guild.statusCode, 201, guild.body);
  return addMember(String(guild.json().id), name);
}

/** A new agent in the guild, created over HTTP. */
async function addMember(guildId: string, name: string): Promise<Member> {
  const agent = await app.inject({
    method: "POST",
    url: `/api/guilds/${guildId}/agents`,
    headers: OWNER,
    payload: { name, config: { model: TEST_MODEL, browser: false } },
  });
  assert.equal(agent.statusCode, 201, agent.body);
  return { guildId, agentId: String(agent.json().id), name };
}

/** A second `ready` instance of the agent, beside its primary on the same machine. */
async function addSecondInstance(agentId: string): Promise<InstanceId> {
  const primary = await getAgent(database.pool, agentId);
  assert.ok(primary);
  const id = newInstanceId();
  await insertInstance(
    database.pool,
    { id, agentId, ordinal: 2, machineId: primary.machine_id, state: "ready" },
    new Date(),
  );
  return id;
}

/** Starts a direct run on the instance over HTTP and returns the hold its model call waits on. */
async function holdDirectRun(agentId: string, instanceId: string): Promise<{ runId: string; hold: Hold }> {
  const before = calls.length;
  const started = await app.inject({
    method: "POST",
    url: `/api/agents/${agentId}/runs`,
    headers: OWNER,
    payload: { message: "work", instance_id: instanceId },
  });
  assert.equal(started.statusCode, 202, started.body);
  assert.equal(started.json().instance_id, instanceId);
  return { runId: String(started.json().id), hold: await callAfter(before) };
}

/** The hold of the first model call made after the first `count`. */
async function callAfter(count: number): Promise<Hold> {
  await waitUntil(`model call ${count + 1} is made`, () => calls.length > count);
  const hold = calls[count];
  assert.ok(hold);
  return hold;
}

/** Has other work claim the instance just before the next claim is decided; resolves with that work's claim. */
function takeInstanceBeforeNextClaim(instanceId: string): Promise<Claim> {
  const { generations } = loop;
  const original = generations.claim.bind(generations);
  const taken = deferred<Claim>();
  generations.claim = (candidates, runId, scheduleId) => {
    generations.claim = original;
    const other = original(candidates.filter((candidate) => candidate.instanceId === instanceId), "r_other");
    assert.ok(other, "the instance was free when the delivery was admitted");
    taken.resolve(other);
    return original(candidates, runId, scheduleId);
  };
  return taken.promise;
}

/** Posts a message tagging the agent in its guild's chat; returns the message's seq. */
async function mention(member: Member, text: string): Promise<number> {
  return mentionAll(member.guildId, [member], text);
}

/** Posts one message tagging each of the guild's `members` in its chat; returns the message's seq. */
async function mentionAll(guildId: string, members: Member[], text: string): Promise<number> {
  const posted = await app.inject({
    method: "POST",
    url: `/api/guilds/${guildId}/group-chat/messages`,
    headers: OWNER,
    payload: { content: `${members.map((member) => `@${member.name}`).join(" ")} ${text}` },
  });
  assert.equal(posted.statusCode, 202, posted.body);
  assert.deepEqual(new Set(posted.json().tagged_agent_ids), new Set(members.map((member) => member.agentId)));
  return Number(posted.json().seq);
}

async function groupRuns(agentId: string): Promise<GroupRun[]> {
  const result = await database.pool.query<GroupRun>(
    `SELECT id, instance_id, status, group_chat_through_seq::int AS through_seq
     FROM runs WHERE agent_id = $1 AND kind = 'group' ORDER BY created_at, id`,
    [agentId],
  );
  return result.rows;
}

async function cursorOf(agentId: string): Promise<number> {
  const result = await database.pool.query<{ cursor: number }>(
    "SELECT group_chat_delivered_through::int AS cursor FROM agents WHERE id = $1",
    [agentId],
  );
  const row = result.rows[0];
  assert.ok(row);
  return row.cursor;
}

/** The agent's one group run, once it exists. */
async function onlyGroupRun(agentId: string): Promise<GroupRun> {
  await waitUntil("a group run starts", async () => (await groupRuns(agentId)).length > 0);
  const runs = await groupRuns(agentId);
  assert.equal(runs.length, 1);
  const [run] = runs;
  assert.ok(run);
  return run;
}

/** Fails if a delivery to the agent starts, or its cursor leaves `cursor`, within `SETTLE_MS`. */
async function assertDeliveryWaits(agentId: string, cursor: number): Promise<void> {
  await sleep(SETTLE_MS);
  assert.deepEqual(await groupRuns(agentId), [], "no group run starts");
  assert.deepEqual(startedEvents, [], "no delivery is announced");
  assert.equal(await cursorOf(agentId), cursor, "the cursor stays");
}

/** Waits for the guild's dispatcher to stop, and checks the agent had one group run through `seq`. */
async function assertDeliveredOnce(member: Member, seq: number): Promise<void> {
  await waitUntil("the dispatcher stops", async () => {
    const state = await app.inject({ method: "GET", url: `/api/guilds/${member.guildId}/group-chat`, headers: OWNER });
    assert.equal(state.statusCode, 200, state.body);
    return state.json().dispatching === false;
  });
  assert.deepEqual(
    (await groupRuns(member.agentId)).map((run) => [run.status, run.through_seq]),
    [["completed", seq]],
  );
  assert.deepEqual(startedEvents, [member.agentId], "one delivery was announced");
  assert.equal(await cursorOf(member.agentId), seq);
}

test("a mention starts a group run on the free instance while another instance generates", { timeout: 60_000 }, async () => {
  const member = await newMember("onefree");
  const second = await addSecondInstance(member.agentId);
  const direct = await holdDirectRun(member.agentId, member.agentId);

  const seq = await mention(member, "look at this");
  const run = await onlyGroupRun(member.agentId);
  assert.equal(run.instance_id, second);
  assert.equal(run.status, "active");
  assert.equal(loop.isGenerating(direct.runId), true, "the direct run still generates");

  (await callAfter(1)).resolve();
  await assertDeliveredOnce(member, seq);
  assert.equal(loop.isGenerating(direct.runId), true, "the delivery ended without the direct run ending");
});

test("with every instance busy two mentions wait, and the first release starts one group run over both", { timeout: 60_000 }, async () => {
  const member = await newMember("allbusy");
  const second = await addSecondInstance(member.agentId);
  const first = await holdDirectRun(member.agentId, member.agentId);
  const other = await holdDirectRun(member.agentId, second);
  const cursor = await cursorOf(member.agentId);

  await mention(member, "first question");
  const seq = await mention(member, "second question");
  await assertDeliveryWaits(member.agentId, cursor);

  other.hold.resolve();
  const run = await onlyGroupRun(member.agentId);
  assert.equal(run.instance_id, second, "the released instance takes it");
  assert.equal(run.through_seq, seq, "its snapshot covers both messages");
  assert.equal(loop.isGenerating(first.runId), true);
  assert.equal(await cursorOf(member.agentId), cursor, "the cursor moves only once the run ends");

  (await callAfter(2)).resolve();
  await assertDeliveredOnce(member, seq);
  assert.equal(loop.isGenerating(first.runId), true);
});

test("an agent with one instance waits while it generates, and its release starts one group run", { timeout: 60_000 }, async () => {
  const member = await newMember("single");
  const direct = await holdDirectRun(member.agentId, member.agentId);
  const cursor = await cursorOf(member.agentId);

  const seq = await mention(member, "when you are done");
  await assertDeliveryWaits(member.agentId, cursor);

  direct.hold.resolve();
  assert.equal((await onlyGroupRun(member.agentId)).instance_id, member.agentId);
  (await callAfter(1)).resolve();
  await assertDeliveredOnce(member, seq);
});

test("a delivery that loses its free instance before its claim waits for a release, its cursor kept", { timeout: 60_000 }, async () => {
  const member = await newMember("raced");
  const second = await addSecondInstance(member.agentId);
  await holdDirectRun(member.agentId, member.agentId);
  const cursor = await cursorOf(member.agentId);
  const taken = takeInstanceBeforeNextClaim(second);

  const seq = await mention(member, "quick one");
  const other = await taken;
  await sleep(SETTLE_MS);
  assert.deepEqual(await groupRuns(member.agentId), [], "no group run starts");
  assert.equal(await cursorOf(member.agentId), cursor, "the cursor stays");

  loop.generations.release(other);
  assert.equal((await onlyGroupRun(member.agentId)).instance_id, second);
  (await callAfter(1)).resolve();
  await waitUntil("the cursor moves", async () => (await cursorOf(member.agentId)) === seq);
  assert.equal((await groupRuns(member.agentId)).length, 1);
});

test("a delivery the plan's concurrent runs refuse waits for a slot release instead of retrying", { timeout: 60_000 }, async () => {
  const member = await newMember("capped");
  await addSecondInstance(member.agentId);
  const direct = await holdDirectRun(member.agentId, member.agentId);
  const cursor = await cursorOf(member.agentId);
  caps.maxConcurrentRuns = 1;

  const seq = await mention(member, "when the plan has room");
  await waitUntil("the delivery is attempted", () => startedEvents.length > 0);
  await sleep(RETRY_WATCH_MS);
  assert.deepEqual(startedEvents, [member.agentId], "one delivery is attempted");
  assert.deepEqual(await groupRuns(member.agentId), [], "no group run is created");
  assert.equal(await cursorOf(member.agentId), cursor, "the cursor stays");

  direct.hold.resolve();
  await onlyGroupRun(member.agentId);
  (await callAfter(1)).resolve();
  await waitUntil("the cursor moves", async () => (await cursorOf(member.agentId)) === seq);
  assert.deepEqual(
    (await groupRuns(member.agentId)).map((run) => [run.status, run.through_seq]),
    [["completed", seq]],
  );
  assert.deepEqual(startedEvents, [member.agentId, member.agentId], "the release starts one delivery");
});

test("two deliveries the plan refuses together do not wake each other, and each slot release admits one", { timeout: 60_000 }, async () => {
  const holder = await newMember("holder");
  const left = await newMember("left");
  const right = await addMember(left.guildId, "right");
  const members = [left, right];
  const direct = await holdDirectRun(holder.agentId, holder.agentId);
  const cursors = await Promise.all(members.map((member) => cursorOf(member.agentId)));
  caps.maxConcurrentRuns = 1;

  const seq = await mentionAll(left.guildId, members, "when the plan has room");
  await waitUntil("both deliveries are attempted", () => members.every((member) => startedEvents.includes(member.agentId)));
  await sleep(RETRY_WATCH_MS);
  assert.equal(startedEvents.length, 2, "each delivery is attempted once");
  assert.deepEqual(await Promise.all(members.map((member) => groupRuns(member.agentId))), [[], []], "no group run is created");
  assert.deepEqual(await Promise.all(members.map((member) => cursorOf(member.agentId))), cursors, "the cursors stay");

  direct.hold.resolve();
  const firstCall = await callAfter(1);
  await sleep(RETRY_WATCH_MS);
  const runs = await Promise.all(members.map((member) => groupRuns(member.agentId)));
  const admitted = members.filter((_, index) => runs[index]?.length === 1);
  const refused = members.filter((_, index) => runs[index]?.length === 0);
  assert.deepEqual([admitted.length, refused.length], [1, 1], "the slot admits one delivery");
  assert.equal(startedEvents.length, 4, "the release has each delivery attempted once more");
  assert.deepEqual(finishedEvents, []);

  firstCall.resolve();
  (await callAfter(2)).resolve();
  await waitUntil("both deliveries finish", () => finishedEvents.length >= 2);
  await sleep(SETTLE_MS);
  assert.deepEqual(finishedEvents, [...admitted, ...refused].map((member) => member.agentId), "each is delivered once, in turn");
  assert.equal(startedEvents.length, 5, "the second release starts the delivery still waiting");
  for (const member of members) {
    assert.deepEqual(
      (await groupRuns(member.agentId)).map((run) => [run.status, run.through_seq]),
      [["completed", seq]],
    );
    assert.equal(await cursorOf(member.agentId), seq);
  }
});

/** A stored group run's input: its Group Chat info, the history its State shows, and what the run and its opening message record. */
async function groupRunInput(runId: string) {
  const rows = await listMessages(database.pool, runId);
  const opening = rows.find((row) => row.metadata.source === "group_chat");
  const system = rows.find((row) => row.payload.role === "system");
  assert.ok(opening && system);
  const info = JSON.parse(String(opening.payload.content).slice("Group Chat info: ".length)) as {
    addressedMessages: Array<{ seq: number; content: string; replyToSeq?: number }>;
    replyParents: Array<{ seq: number; content: string }>;
    latestMessage: { seq: number; content?: string };
    youWereTagged: boolean;
  };
  const state = /^State: (\{\n[\s\S]*?\n\})\n<\/state>/m.exec(String(system.payload.content))?.[1];
  assert.ok(state, "the system prompt carries the State");
  const history = (JSON.parse(state) as { group: { history: Array<{ seq: number }> } }).group.history;
  const run = await database.pool.query<{ wake_seq: number | null; metadata: RunMetadata }>(
    `SELECT wm.seq::int AS wake_seq, r.metadata
     FROM runs r LEFT JOIN group_messages wm ON wm.id = r.wake_group_message_id WHERE r.id = $1`,
    [runId],
  );
  const stored = run.rows[0];
  assert.ok(stored);
  return { info, history: history.map((item) => item.seq), opening: opening.metadata, wakeSeq: stored.wake_seq, metadata: stored.metadata };
}

/** Posts an operator message in the guild's chat, replying to `replyToSeq` when given; returns its seq. */
async function post(guildId: string, content: string, replyToSeq?: number): Promise<number> {
  const posted = await app.inject({
    method: "POST",
    url: `/api/guilds/${guildId}/group-chat/messages`,
    headers: OWNER,
    payload: { content, ...(replyToSeq === undefined ? {} : { reply_to_seq: replyToSeq }) },
  });
  assert.equal(posted.statusCode, 202, posted.body);
  return Number(posted.json().seq);
}

test("a question a busy agent was asked reaches its run behind more posts than history shows", { timeout: 120_000 }, async () => {
  const member = await newMember("heldq");
  const peer = await addMember(member.guildId, "heldpeer");
  const direct = await holdDirectRun(member.agentId, member.agentId);

  const question = await mention(member, "which region do we launch in first?");
  let latest = question;
  for (let index = 1; index <= 45; index += 1) {
    latest = await mention(peer, `unrelated note ${index}`);
  }
  direct.hold.resolve();
  await waitUntil("the member's group run starts", async () => (await groupRuns(member.agentId)).length > 0);
  const [run] = await groupRuns(member.agentId);
  assert.ok(run);
  const input = await groupRunInput(run.id);

  assert.deepEqual(input.info.addressedMessages.map((item) => [item.seq, item.content]), [
    [question, `@${member.name} which region do we launch in first?`],
  ]);
  assert.deepEqual(input.info.replyParents, []);
  assert.equal(input.info.youWereTagged, true);
  // A newer post for someone else stays in view as the latest message, and the run is not linked to it.
  assert.equal(input.info.latestMessage.seq, latest);
  assert.equal(input.info.latestMessage.content, `@${peer.name} unrelated note 45`);
  assert.equal(input.wakeSeq, question);
  assert.equal(input.opening.group_seq, question);
  assert.deepEqual(input.opening.recipients, [member.name]);
  // History is optional context alone: neither the question nor the latest message is repeated in it.
  assert.equal(input.history.length, 10);
  assert.equal(input.history.includes(question) || input.history.includes(latest), false);
  assert.deepEqual(input.metadata.typesafe?.recipients, {
    wake_seq: question,
    decisions: [{ seq: question, recipient_ids: [member.agentId], source: "tags", names: [member.name] }],
  });
});

test("every question asked while an agent was busy reaches one run in order, each reply with its parent once", { timeout: 120_000 }, async () => {
  const member = await newMember("batchq");
  const peer = await addMember(member.guildId, "batchpeer");
  const direct = await holdDirectRun(member.agentId, member.agentId);

  const parentA = await mention(peer, "plan A is ready");
  const parentB = await mention(peer, "plan B is ready");
  const questions: number[] = [];
  for (let index = 1; index <= 11; index += 1) {
    questions.push(await mention(member, `question ${index}`));
  }
  const replies = [
    await post(member.guildId, `@${member.name} first thought on A`, parentA),
    await post(member.guildId, `@${member.name} second thought on A`, parentA),
    await post(member.guildId, `@${member.name} a thought on B`, parentB),
    await post(member.guildId, `@${member.name} and on question 1`, questions[0]),
  ];
  direct.hold.resolve();
  await waitUntil("the member's group run starts", async () => (await groupRuns(member.agentId)).length > 0);
  const [run] = await groupRuns(member.agentId);
  assert.ok(run);
  const input = await groupRunInput(run.id);

  assert.deepEqual(input.info.addressedMessages.map((item) => item.seq), [...questions, ...replies]);
  assert.deepEqual(input.info.addressedMessages.slice(0, 11).map((item) => item.content), questions.map((_, index) => `@${member.name} question ${index + 1}`));
  // Two replies share a parent, and a parent that is itself a question is not repeated.
  assert.deepEqual(input.info.replyParents.map((item) => item.seq), [parentA, parentB]);
  assert.deepEqual(input.info.latestMessage, { seq: replies[3] });
  const supplied = new Set([...questions, ...replies, parentA, parentB]);
  assert.equal(input.history.some((seq) => supplied.has(seq)), false, "no text is given twice");
  assert.equal(input.wakeSeq, replies[3]);
  const recipients = input.metadata.typesafe?.recipients;
  assert.ok(recipients && "decisions" in recipients);
  assert.deepEqual(recipients.decisions.map((item) => item.seq), [...questions, ...replies]);
});

test("a mention waits while a login copy holds both instances", { timeout: 60_000 }, async () => {
  const member = await newMember("held");
  const second = await addSecondInstance(member.agentId);
  await database.pool.query(`UPDATE agents SET config = config || '{"browser": true}' WHERE id = $1`, [member.agentId]);
  const cursor = await cursorOf(member.agentId);
  const gate = { reached: deferred<void>(), open: deferred<void>() };
  sandboxes.stopGate = gate;
  const copying = app.inject({
    method: "POST",
    url: `/api/agents/${member.agentId}/instances/${second}/logins`,
    headers: OWNER,
    payload: { source_instance_id: member.agentId, browser: true },
  });
  await gate.reached.promise;

  const seq = await mention(member, "are you there");
  await assertDeliveryWaits(member.agentId, cursor);

  sandboxes.stopGate = null;
  gate.open.resolve();
  await copying;
  assert.equal((await onlyGroupRun(member.agentId)).instance_id, member.agentId, "the hold's end starts it on the first instance");
  (await callAfter(0)).resolve();
  await assertDeliveredOnce(member, seq);
});

test("a change of machine beside a generation leaves its container, and the next start is in the new machine's pool", { timeout: 60_000 }, async () => {
  const member = await newMember("changed");
  const agent = await getAgent(database.pool, member.agentId);
  assert.ok(agent);
  const target = await app.inject({
    method: "POST",
    url: "/api/orgs/org_home/machines",
    headers: OWNER,
    payload: { name: "group-dispatch-target", box: "standard" },
  });
  assert.equal(target.statusCode, 201, target.body);
  const targetId = String(target.json().id);
  const direct = await holdDirectRun(member.agentId, member.agentId);
  await loop.runtimes.start(agent);
  const poolOf = () => sandboxes.containers.filter((container) => container.instanceId === member.agentId).map((container) => container.machineId);
  const changed = await app.inject({
    method: "PUT", url: `/api/agents/${member.agentId}/machine`, headers: OWNER, payload: { machine_id: targetId },
  });
  assert.equal(changed.statusCode, 200, changed.body);
  assert.deepEqual(poolOf(), [agent.machine_id], "the running container stays in the pool it started in");

  direct.hold.resolve();
  await waitUntil("the generation ends", () => !loop.generations.isInstanceClaimed(member.agentId));
  const moved = await getAgent(database.pool, member.agentId);
  assert.ok(moved);
  assert.equal(moved.home_machine_id, agent.machine_id, "the home stays where it is");
  await loop.runtimes.stopUnlessClaimed(member.agentId);
  await loop.runtimes.start(moved);
  assert.deepEqual(poolOf(), [targetId]);
});
