import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { groupChatUserMessage } from "../../src/groupchat/wake.js";
import { listGroupMessages } from "../../src/db/group-chat.js";
import {
  BYSTANDER,
  createdId,
  JSON_BODY,
  objectiveWorld,
  OWNER,
  TEAMMATE,
  type Headers,
  type ObjectiveWorld,
  type Room,
} from "../helpers/objectives.js";

/** A chat message as the API sends it, as far as these tests read it. */
type MessageBody = {
  seq: number;
  content: string;
  reply_to_seq: number | null;
  request_id: string | null;
  answer_to_request_id: string | null;
  objective_id: string | null;
};

/** A request as the API sends it, as far as these tests read it. */
type RequestBody = { id: string; state: string; objective_id: string | null; objective_title: string | null };

let world: ObjectiveWorld;
const changed: Array<{ guildId: string; objectiveId: string | undefined }> = [];

before(async () => {
  world = await objectiveWorld("objlinks");
  world.generation.groupChat.observe(async (guildId, ...[event, data]) => {
    if (event === "guild.objectives.changed") {
      changed.push({ guildId, objectiveId: data.objective_id });
    }
  });
});

after(async () => {
  await world.close();
});

async function open(place: Room, title = "Ship the importer"): Promise<string> {
  return createdId(await world.call(place, "objective_create", { title, summary: "CSV import", reason: "asked" }));
}

async function get<T>(url: string, headers: Headers = OWNER): Promise<T> {
  const response = await world.app.inject({ method: "GET", url, headers });
  assert.equal(response.statusCode, 200, response.body);
  return response.json() as T;
}

function send(url: string, headers: Headers, payload?: object) {
  return world.app.inject({ method: "POST", url, headers: payload ? { ...headers, ...JSON_BODY } : headers, ...(payload ? { payload } : {}) });
}

function messages(place: Room): Promise<MessageBody[]> {
  return get<MessageBody[]>(`${place.base}/group-chat/messages`);
}

async function objectiveState(id: string) {
  const result = await world.db.query(`SELECT state, state_before_blocked, waiting_kind, waiting_request_id FROM objectives WHERE id = $1`, [id]);
  return result.rows[0];
}

async function lastActivity(id: string) {
  const result = await world.db.query(
    `SELECT kind, values, actor_type, actor_id, actor_name, run_id FROM objective_activity WHERE objective_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [id],
  );
  return result.rows[0];
}

/** Asks the teammate a question linked to the objective, and returns the request's id. */
async function ask(place: Room, objectiveId: string | null, content = "Which region first?"): Promise<string> {
  const asked = await world.call(place, "group_post", {
    content,
    request_answer_from: "teammate-obj",
    ...(objectiveId === null ? {} : { objective_id: objectiveId }),
  });
  const id = /request_id=(\S+)/.exec(asked.text)?.[1];
  assert.ok(id, asked.text);
  return id;
}

test("an agent's post names the objective it is about, which links the post and its run", async () => {
  const place = await world.room();
  const elsewhere = await world.room();
  const id = await open(place);
  const foreign = await open(elsewhere);

  const posted = await world.call(place, "group_post", { content: "The importer is ready for review.", objective_id: id }, place.peer);
  assert.match(posted.text, /^posted id=\d+ seq=1$/);
  const plain = await world.call(place, "group_post", { content: "Unrelated." });
  assert.match(plain.text, /^posted id=\d+ seq=2$/);
  for (const unknown of ["obj_none", foreign]) {
    const refused = await world.call(place, "group_post", { content: "About another.", objective_id: unknown });
    assert.equal(refused.text, `ERROR: objective_id: objective ${unknown} not found in this guild. Nothing was posted.`);
    const question = await world.call(place, "group_post", { content: "Which?", request_answer_from: "teammate-obj", objective_id: unknown });
    assert.equal(question.text, `ERROR: objective_id: objective ${unknown} not found in this guild. Nothing was posted.`);
  }
  assert.deepEqual((await messages(place)).map((message) => [message.seq, message.objective_id]), [[1, id], [2, null]]);
  assert.deepEqual(await get<RequestBody[]>(`${place.base}/requests`), [], "a refused question opens no request");

  const linked = await world.db.query(`SELECT run_id FROM objective_runs WHERE objective_id = $1 ORDER BY linked_at`, [id]);
  assert.deepEqual(linked.rows.map((row) => row.run_id), [place.runId, place.peer.runId], "the run that posted is linked");
  const activity = await world.db.query(`SELECT kind FROM objective_activity WHERE objective_id = $1`, [id]);
  assert.deepEqual(activity.rows, [{ kind: "created" }], "linking a message writes no activity entry");

  const rows = await listGroupMessages(world.db, place.guildId);
  const [wake] = groupChatUserMessage({ rows, viewerId: place.agentId, addressedSeqs: [1, 2] });
  const info = JSON.parse(String(wake.content).replace("Group Chat info: ", ""));
  assert.equal(info.addressedMessages[0].objectiveId, id, "a linked message carries its objective to the agent given it");
  assert.equal("objectiveId" in info.addressedMessages[1], false);
});

test("an operator's message mentions one objective, and a reply takes its parent's", async () => {
  const place = await world.room();
  const first = await open(place, "First");
  const second = await open(place, "Second");
  const url = `${place.base}/group-chat/messages`;
  const post = async (payload: object, headers: Headers = OWNER): Promise<MessageBody> => {
    const response = await send(url, headers, payload);
    assert.equal(response.statusCode, 202, response.body);
    return response.json() as MessageBody;
  };

  const mention = await post({ content: "Where does this stand?", objective_id: first });
  assert.equal(mention.objective_id, first);
  assert.equal((await post({ content: "No objective." })).objective_id, null);
  assert.equal((await post({ content: "Go on.", reply_to_seq: mention.seq }, BYSTANDER)).objective_id, first, "a reply that names none takes its parent's");
  assert.equal((await post({ content: "Aside.", reply_to_seq: mention.seq, objective_id: null })).objective_id, null, "null links none");
  assert.equal((await post({ content: "About the other.", reply_to_seq: mention.seq, objective_id: second })).objective_id, second);
  assert.equal((await post({ content: "Reply to a plain one.", reply_to_seq: 2 })).objective_id, null);

  const before = (await messages(place)).length;
  const unknown = await send(url, OWNER, { content: "About nothing.", objective_id: "obj_none" });
  assert.equal(unknown.statusCode, 422, unknown.body);
  assert.match(unknown.body, /objective obj_none not found in this guild/);
  assert.equal((await send(url, OWNER, { content: "x", objective_id: "" })).statusCode, 422);
  assert.equal((await messages(place)).length, before, "a message that names an unknown objective is not posted");
});

test("an objective waits on an open request asked for it, and returns to its earlier state when the request is answered", async () => {
  const place = await world.room();
  const id = await open(place);
  const other = await open(place, "Another");
  await world.call(place, "objective_update", { id, reason: "delivered", state: "in_review" });
  const unlinked = await ask(place, null, "Unlinked question?");
  const elsewhere = await ask(place, other, "About the other?");
  const requestId = await ask(place, id);

  const [, , listed] = await get<RequestBody[]>(`${place.base}/requests`);
  assert.deepEqual([listed?.id, listed?.objective_id, listed?.objective_title], [requestId, id, "Ship the importer"]);
  const inbox = await get<{ requests: Array<RequestBody & { guild_id: string }> }>("/api/notifications", TEAMMATE);
  const card = inbox.requests.find((request) => request.id === requestId);
  assert.deepEqual([card?.objective_id, card?.objective_title], [id, "Ship the importer"], "the Inbox card names the objective");
  const question = (await messages(place)).find((message) => message.request_id === requestId);
  assert.equal(question?.objective_id, id);

  for (const wrong of [unlinked, elsewhere]) {
    const refused = await world.call(place, "objective_update", { id, reason: "r", state: "blocked", waiting_on: { request_id: wrong } });
    assert.equal(
      refused.text,
      `ERROR: waiting_on: the question of request ${wrong} is not linked to this objective; ask it with objective_id set to ${id}`,
    );
  }
  const blocked = await world.call(place, "objective_update", { id, reason: "needs the region", state: "blocked", waiting_on: { request_id: requestId } });
  assert.deepEqual(blocked.text.split("\n"), [`objective ${id}`, "state: in_review → blocked", `waiting_on: (none) → request ${requestId}`]);
  assert.deepEqual(await objectiveState(id), { state: "blocked", state_before_blocked: "in_review", waiting_kind: "request", waiting_request_id: requestId });

  const events = changed.length;
  const answered = await send(`${place.base}/requests/${requestId}/answer`, TEAMMATE, { content: "EU first" });
  assert.equal(answered.statusCode, 200, answered.body);
  assert.deepEqual(await objectiveState(id), { state: "in_review", state_before_blocked: null, waiting_kind: null, waiting_request_id: null });
  assert.deepEqual(await lastActivity(id), {
    kind: "wait_ended",
    values: { kind: "wait_ended", request_id: requestId, outcome: "answered", state: "in_review" },
    actor_type: "user",
    actor_id: "user_teammate_obj",
    actor_name: "teammate-obj",
    run_id: null,
  });
  assert.deepEqual(changed.slice(events), [{ guildId: place.guildId, objectiveId: id }]);
  const answer = (await messages(place)).at(-1);
  assert.deepEqual([answer?.answer_to_request_id, answer?.objective_id, answer?.reply_to_seq], [requestId, id, question?.seq], "the answer takes the question's objective");
  const read = await world.call(place, "objective_get", { id });
  assert.match(read.text, new RegExp(`wait_ended by user teammate-obj\\n  changed: request ${requestId} answered; state: blocked → in_review\\n`));

  const settled = await world.call(place, "objective_update", { id, reason: "r", state: "blocked", waiting_on: { request_id: requestId } });
  assert.equal(settled.text, `ERROR: waiting_on: request ${requestId} is answered; an objective waits on an open request`);
  assert.equal((await objectiveState(id))?.state, "in_review");
});

test("a withdrawal ends the wait and wakes nobody", async () => {
  const place = await world.room();
  const id = await open(place);
  const requestId = await ask(place, id);
  const second = await ask(place, id, "And which tier?");
  await world.call(place, "objective_update", { id, reason: "needs the region", state: "blocked", waiting_on: { request_id: requestId } });

  assert.equal((await send(`${place.base}/requests/${second}/withdraw`, OWNER)).statusCode, 200);
  assert.equal((await objectiveState(id))?.state, "blocked", "it waits on one of its requests; settling another leaves it");
  const count = (await messages(place)).length;
  const withdrawn = await send(`${place.base}/requests/${requestId}/withdraw`, OWNER);
  assert.equal(withdrawn.statusCode, 200, withdrawn.body);
  assert.deepEqual(await objectiveState(id), { state: "open", state_before_blocked: null, waiting_kind: null, waiting_request_id: null });
  const entry = await lastActivity(id);
  assert.deepEqual([entry?.kind, entry?.values, entry?.actor_type, entry?.actor_id], [
    "wait_ended",
    { kind: "wait_ended", request_id: requestId, outcome: "withdrawn", state: "open" },
    "user",
    "user_operator",
  ]);
  assert.equal((await messages(place)).length, count, "a withdrawal posts nothing");
  const chat = await get<{ pending_agent_count: number }>(`${place.base}/group-chat`);
  assert.equal(chat.pending_agent_count, 0);
});

test("deleting the agent that asked ends the waits on its requests", async () => {
  const place = await world.room();
  const id = await open(place);
  const asked = await world.call(place, "group_post", { content: "Which region?", request_answer_from: "teammate-obj", objective_id: id }, place.peer);
  const requestId = /request_id=(\S+)/.exec(asked.text)?.[1] ?? "";
  await world.call(place, "objective_update", { id, reason: "needs the region", state: "blocked", waiting_on: { request_id: requestId } });
  const events = changed.length;
  const deleted = await world.app.inject({ method: "DELETE", url: `/api/agents/${place.peer.agentId}`, headers: OWNER });
  assert.ok(deleted.statusCode < 300, deleted.body);
  assert.deepEqual(await objectiveState(id), { state: "open", state_before_blocked: null, waiting_kind: null, waiting_request_id: null });
  const entry = await lastActivity(id);
  assert.deepEqual([entry?.kind, entry?.values, entry?.actor_type, entry?.actor_id, entry?.actor_name], [
    "wait_ended",
    { kind: "wait_ended", request_id: requestId, outcome: "withdrawn", state: "open" },
    "platform",
    null,
    "platform",
  ]);
  assert.ok(changed.slice(events).some((event) => event.guildId === place.guildId && event.objectiveId === undefined));
});

test("a request keeps the objective of its question through a clear of the chat", async () => {
  const place = await world.room();
  const id = await open(place);
  const requestId = await ask(place, id);
  await world.call(place, "objective_update", { id, reason: "needs the region", state: "blocked", waiting_on: { request_id: requestId } });
  const cleared = await world.app.inject({ method: "DELETE", url: `${place.base}/group-chat/messages`, headers: OWNER });
  assert.ok(cleared.statusCode < 300, cleared.body);
  assert.deepEqual(await messages(place), []);
  const [listed] = await get<RequestBody[]>(`${place.base}/requests`);
  assert.deepEqual([listed?.id, listed?.objective_id, listed?.objective_title], [requestId, id, "Ship the importer"]);
  assert.equal((await objectiveState(id))?.state, "blocked", "clearing the chat leaves the wait");

  const answered = await send(`${place.base}/requests/${requestId}/answer`, TEAMMATE, { content: "EU first" });
  assert.equal(answered.statusCode, 200, answered.body);
  const [answer] = await messages(place);
  assert.deepEqual([answer?.answer_to_request_id, answer?.objective_id, answer?.reply_to_seq], [requestId, id, null]);
  assert.equal((await objectiveState(id))?.state, "open");
});
