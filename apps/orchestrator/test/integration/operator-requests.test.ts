import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { deleteAgent } from "../../src/db/agents.js";
import { getOperatorRequest, listAgentOpenRequests } from "../../src/db/operator-requests.js";
import { insertMember } from "../../src/db/orgs.js";
import { createRun } from "../../src/db/runs.js";
import { insertUser } from "../../src/db/users.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { addTestAgent } from "../helpers/agents.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { agentConfig, runSnapshot } from "../helpers/generation.js";
import { ExportSandboxes } from "../helpers/live.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

type Headers = Record<string, string>;

/** A request as the API sends it, as far as these tests read it. */
type RequestBody = {
  id: string;
  state: string;
  recipient_user_id: string | null;
  recipient_name: string;
  needs_assignment: boolean;
  question: string;
  question_seq: number;
  question_in_chat: boolean;
  answer: string | null;
  answer_seq: number | null;
  closed_by_name: string | null;
};

/** A chat message as the API sends it, as far as these tests read it. */
type MessageBody = {
  seq: number;
  author_type: string;
  content: string;
  reply_to_seq: number | null;
  request_id: string | null;
  answer_to_request_id: string | null;
  tagged: string[];
  tagged_agent_ids: string[];
  tagged_user_ids: string[];
};

const OWNER: Headers = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const TEAMMATE: Headers = { "X-Guilds-User": "user_teammate_req", "X-Guilds-Org": "org_home" };
const BYSTANDER: Headers = { "X-Guilds-User": "user_bystander_req", "X-Guilds-Org": "org_home" };
const JSON_BODY = { "content-type": "application/json" };
const HASHES = { systemPromptHash: "s", agentPromptHash: "t", memoryPromptHash: "m" };

const dbName = uniqueDbName("agent_platform_requests");
let app: FastifyInstance;
let generation: GenerationLoop;
let close: () => Promise<void>;
let db: Awaited<ReturnType<typeof connect>>["pool"];
let guilds = 0;

before(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const database = await connect(await createIsolatedDatabase(dbName));
  db = database.pool;
  const notes = new NotesStore(tempDir("guilds-requests-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const workspaceRoot = tempDir("guilds-requests-workspaces-");
  generation = generationLoop(db, {
    mcp: mcpPool(db),
    notes,
    workspaceRoot,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: new ExportSandboxes(workspaceRoot),
  });
  app = await buildApp(database, { db, notes, scripts: agentScripts(db), schedules: agentSchedules(db), generation });
  for (const [userId, name] of [["user_teammate_req", "teammate-req"], ["user_bystander_req", "bystander-req"]] as const) {
    await insertUser(db, { userId, name, image: null, email: `${name}@example.com` }, new Date());
    await insertMember(db, { org_id: "org_home", user_id: userId, role: "member" }, new Date());
  }
  close = async () => {
    await app.close();
    await generation.close();
    await database.close();
  };
});

after(async () => {
  await close();
  await dropIsolatedDatabase(dbName);
});

/** A guild, its agent, one of the agent's runs, and the path of the guild's routes. */
type Room = { guildId: string; agentId: string; agentName: string; runId: string; base: string };

/** A guild the owner administers and the teammate operates, with a scout agent and one of its runs. */
async function room(): Promise<Room> {
  guilds += 1;
  const created = await app.inject({
    method: "POST",
    url: "/api/guilds",
    headers: { ...OWNER, ...JSON_BODY },
    payload: { name: `request-room-${guilds}`, visibility: "org" },
  });
  assert.equal(created.statusCode, 201, created.body);
  const guildId = String(created.json().id);
  const added = await app.inject({
    method: "PUT",
    url: `/api/guilds/${guildId}/operators/user_teammate_req`,
    headers: { ...OWNER, ...JSON_BODY },
    payload: { role: "operator" },
  });
  assert.equal(added.statusCode, 200, added.body);
  const agentId = `a_req_${guilds}`;
  const runId = `r_req_${guilds}`;
  const agentName = `scout-${guilds}`;
  await addTestAgent(db, "org_home", { agentId, guildId, name: agentName, config: agentConfig({}) }, new Date());
  await createRun(
    db,
    {
      runId,
      agentId,
      instanceId: primaryInstanceId(agentId),
      configSnapshot: runSnapshot(),
      systemContent: "sys",
      promptContent: "prompt",
      userContent: null,
      ...HASHES,
    },
    new Date(),
  );
  return { guildId, agentId, agentName, runId, base: `/api/guilds/${guildId}` };
}

/** Asks `recipient` a question from the room's run, as one `group_post` call does. */
function ask(place: Room, recipient: string, content: string, toolCallId: string): Promise<string> {
  const { guildId, agentId, agentName, runId } = place;
  return generation.requests.askFromRun({ guildId, agentId, agentName, runId, content, recipient, toolCallId });
}

function requestId(result: string): string {
  const id = /request_id=(\S+)/.exec(result)?.[1];
  assert.ok(id, `no request id in ${result}`);
  return id;
}

async function get<T>(url: string, headers: Headers): Promise<T> {
  const response = await app.inject({ method: "GET", url, headers });
  assert.equal(response.statusCode, 200, response.body);
  return response.json() as T;
}

function send(method: "POST" | "PUT", url: string, headers: Headers, payload?: object) {
  return app.inject({ method, url, headers: payload ? { ...headers, ...JSON_BODY } : headers, ...(payload ? { payload } : {}) });
}

/** The ids of the room's requests in the user's inbox; the inbox spans every guild of the organisation. */
async function inboxIds(headers: Headers, place: Room): Promise<string[]> {
  const inbox = await get<{ requests: Array<RequestBody & { guild_id: string }> }>("/api/notifications", headers);
  return inbox.requests.filter((request) => request.guild_id === place.guildId).map((request) => request.id);
}

test("a question is posted once, stays open through reads, and only its operator answers it", { timeout: 60_000 }, async () => {
  const place = await room();
  const result = await ask(place, "teammate-req", "Which region first? @operator @scout", "call_1");
  const id = requestId(result);
  assert.match(result, /^posted id=\d+ seq=1 request_id=req_/);
  assert.equal(await ask(place, "teammate-req", "Which region first? @operator @scout", "call_1"), result, "a replayed call answers as it did");

  const messages = await get<MessageBody[]>(`${place.base}/group-chat/messages`, OWNER);
  assert.equal(messages.length, 1, "one invocation posts one message");
  assert.equal(messages[0]?.request_id, id);
  assert.deepEqual(
    [messages[0]?.tagged, messages[0]?.tagged_agent_ids, messages[0]?.tagged_user_ids],
    [[], [], []],
    "names in a request's text select nobody",
  );
  const chat = await get<{ agent_message_count: number; pending_agent_count: number }>(`${place.base}/group-chat`, OWNER);
  assert.equal(chat.agent_message_count, 1, "asking is one agent message against the guild's limit");
  assert.equal(chat.pending_agent_count, 0, "a request wakes no agent");

  assert.deepEqual(await inboxIds(TEAMMATE, place), [id]);
  assert.deepEqual(await inboxIds(OWNER, place), [], "a request reaches the operator it names alone");
  await send("PUT", `${place.base}/group-chat/read`, TEAMMATE, { seen_through_seq: 1 });
  assert.deepEqual(await inboxIds(TEAMMATE, place), [id], "reading the chat leaves the request open");
  const [listed] = await get<RequestBody[]>(`${place.base}/requests`, BYSTANDER);
  assert.deepEqual(
    [listed?.id, listed?.state, listed?.recipient_name, listed?.question_seq, listed?.question_in_chat],
    [id, "open", "teammate-req", 1, true],
  );
  assert.deepEqual(
    (await listAgentOpenRequests(db, place.agentId)).map((row) => [row.id, row.recipient_name]),
    [[id, "teammate-req"]],
    "the asker's next runs list its open question",
  );

  const reply = await send("POST", `${place.base}/group-chat/messages`, TEAMMATE, { content: "Do you mean launch regions?", reply_to_seq: 1 });
  assert.equal(reply.statusCode, 202, reply.body);
  assert.equal(reply.json().answer_to_request_id, null, "a clarification carries no answer marker");
  assert.deepEqual(await inboxIds(TEAMMATE, place), [id], "and leaves the question open");

  const answerUrl = `${place.base}/requests/${id}/answer`;
  assert.equal((await send("POST", answerUrl, OWNER, { content: "EU" })).statusCode, 403, "another operator cannot answer");
  assert.equal((await send("POST", answerUrl, BYSTANDER, { content: "EU" })).statusCode, 403);
  assert.equal((await send("POST", answerUrl, TEAMMATE, { content: "  " })).statusCode, 422);
  const answered = await send("POST", answerUrl, TEAMMATE, { content: "EU first, tell @operator" });
  assert.equal(answered.statusCode, 200, answered.body);
  const settled = answered.json() as RequestBody;
  assert.deepEqual([settled.state, settled.answer, settled.closed_by_name], ["answered", "EU first, tell @operator", "teammate-req"]);

  const after = await get<MessageBody[]>(`${place.base}/group-chat/messages`, OWNER);
  const answer = after.at(-1);
  assert.equal(after.length, 3);
  assert.deepEqual(
    [answer?.seq, answer?.author_type, answer?.content, answer?.reply_to_seq, answer?.answer_to_request_id],
    [settled.answer_seq, "user", "EU first, tell @operator", 1, id],
  );
  assert.deepEqual(answer?.tagged_agent_ids, [place.agentId], "the answer goes to the asker by id");
  assert.deepEqual([answer?.tagged, answer?.tagged_user_ids], [[], []], "a name in the answer reaches nobody else");

  const retried = await send("POST", answerUrl, TEAMMATE, { content: "EU first, tell @operator" });
  assert.equal(retried.statusCode, 200, "the same answer sent again answers as the first did");
  assert.equal((await send("POST", answerUrl, TEAMMATE, { content: "US first" })).statusCode, 409, "a second answer loses");
  assert.equal((await send("POST", `${place.base}/requests/${id}/withdraw`, OWNER)).statusCode, 409);
  assert.equal((await get<MessageBody[]>(`${place.base}/group-chat/messages`, OWNER)).length, 3, "at most one answer message");
  assert.deepEqual(await inboxIds(TEAMMATE, place), []);
  assert.deepEqual(await listAgentOpenRequests(db, place.agentId), []);
});

test("a name that is not one operator's is refused before anything is posted", { timeout: 60_000 }, async () => {
  const place = await room();
  for (const [name, why] of [
    ["nobody", /nobody is not an operator of this guild/],
    [place.agentName, /scout-\d+ is an agent/],
    ["@user", /one operator, not to every operator/],
    ["bystander-req", /bystander-req is not an operator of this guild/],
  ] as const) {
    await assert.rejects(ask(place, name, "Which region first?", `call_${name}`), (error: Error) => {
      assert.match(error.message, why);
      assert.match(error.message, /Operators of this guild: operator, teammate-req\./);
      return true;
    });
  }
  assert.deepEqual(await get<MessageBody[]>(`${place.base}/group-chat/messages`, OWNER), []);
  assert.deepEqual(await get<RequestBody[]>(`${place.base}/requests`, OWNER), [], "a rejected post leaves no request");
  assert.match(await ask(place, "@teammate-req", "Which region first?", "call_at"), /request_id=/, "a leading @ still names the operator");
  assert.notEqual(
    requestId(await ask(place, "teammate-req", "Which region first?", "call_again")),
    requestId(await ask(place, "teammate-req", "Which region first?", "call_third")),
    "distinct calls can ask identical questions",
  );
});

test("concurrent answers and a withdrawal leave one outcome and at most one answer message", { timeout: 60_000 }, async () => {
  const place = await room();
  const id = requestId(await ask(place, "teammate-req", "Ship today?", "call_1"));
  const url = `${place.base}/requests/${id}`;
  const outcomes = await Promise.all([
    send("POST", `${url}/answer`, TEAMMATE, { content: "yes" }),
    send("POST", `${url}/answer`, TEAMMATE, { content: "no" }),
    send("POST", `${url}/withdraw`, OWNER),
  ]);
  assert.deepEqual(outcomes.map((response) => response.statusCode).sort(), [200, 409, 409], "one action wins");
  const request = await getOperatorRequest(db, { guild_id: place.guildId, id });
  const answers = (await get<MessageBody[]>(`${place.base}/group-chat/messages`, OWNER)).filter((message) => message.answer_to_request_id === id);
  assert.equal(answers.length, request?.state === "answered" ? 1 : 0);
  assert.equal(answers[0]?.content ?? null, request?.answer ?? null);
  assert.equal((await send("POST", `${url}/withdraw`, TEAMMATE)).statusCode, 403, "only a guild admin withdraws");
});

test("an admin withdraws a request, and reassigns one to another operator", { timeout: 60_000 }, async () => {
  const place = await room();
  const withdrawn = requestId(await ask(place, "teammate-req", "Still needed?", "call_1"));
  const gone = await send("POST", `${place.base}/requests/${withdrawn}/withdraw`, OWNER);
  assert.equal(gone.statusCode, 200, gone.body);
  assert.deepEqual([gone.json().state, gone.json().closed_by_name], ["withdrawn", "operator"]);
  assert.deepEqual(await inboxIds(TEAMMATE, place), []);
  assert.equal((await send("POST", `${place.base}/requests/${withdrawn}/answer`, TEAMMATE, { content: "yes" })).statusCode, 409);

  const moved = requestId(await ask(place, "teammate-req", "Which budget?", "call_2"));
  const recipient = `${place.base}/requests/${moved}/recipient`;
  assert.equal((await send("PUT", recipient, TEAMMATE, { user_id: "user_operator" })).statusCode, 403);
  assert.equal((await send("PUT", recipient, OWNER, { user_id: "user_bystander_req" })).statusCode, 422, "the new recipient operates the guild");
  const reassigned = await send("PUT", recipient, OWNER, { user_id: "user_operator" });
  assert.equal(reassigned.statusCode, 200, reassigned.body);
  assert.deepEqual([reassigned.json().state, reassigned.json().recipient_name], ["open", "operator"]);
  assert.deepEqual(await inboxIds(OWNER, place), [moved]);
  assert.deepEqual(await inboxIds(TEAMMATE, place), []);
  assert.equal((await send("POST", `${place.base}/requests/${moved}/answer`, TEAMMATE, { content: "10k" })).statusCode, 403, "the earlier recipient cannot answer");
  assert.equal((await send("POST", `${place.base}/requests/${moved}/answer`, OWNER, { content: "10k" })).statusCode, 200);
  assert.equal((await send("PUT", recipient, OWNER, { user_id: "user_teammate_req" })).statusCode, 409);
  assert.equal((await send("POST", `${place.base}/requests/req_unknown/answer`, OWNER, { content: "x" })).statusCode, 404);
});

test("a request whose recipient left the roster needs assignment before anyone answers", { timeout: 60_000 }, async () => {
  const place = await room();
  const id = requestId(await ask(place, "teammate-req", "Renew the licence?", "call_1"));
  const removed = await app.inject({ method: "DELETE", url: `${place.base}/operators/user_teammate_req`, headers: OWNER });
  assert.equal(removed.statusCode, 200, removed.body);
  const [listed] = await get<RequestBody[]>(`${place.base}/requests`, OWNER);
  assert.equal(listed?.needs_assignment, true);
  assert.deepEqual(await inboxIds(OWNER, place), [id], "a guild admin's inbox lists it");
  assert.deepEqual(await inboxIds(TEAMMATE, place), [], "losing the guild's roster removes it from view");
  const stale = await send("POST", `${place.base}/requests/${id}/answer`, TEAMMATE, { content: "yes" });
  assert.equal(stale.statusCode, 403, "and blocks a stale answer");
  assert.match(String(stale.json().detail), /a guild admin must assign the request first/);
  assert.equal((await send("POST", `${place.base}/requests/${id}/answer`, OWNER, { content: "yes" })).statusCode, 403, "an admin assigns before answering");
  assert.equal((await send("PUT", `${place.base}/requests/${id}/recipient`, OWNER, { user_id: "user_operator" })).statusCode, 200);
  assert.equal((await send("POST", `${place.base}/requests/${id}/answer`, OWNER, { content: "yes" })).statusCode, 200);
});

test("an open request survives a cleared chat, and its answer quotes the saved question", { timeout: 60_000 }, async () => {
  const place = await room();
  const id = requestId(await ask(place, "teammate-req", "Line one?\nLine two?", "call_1"));
  const cleared = await app.inject({ method: "DELETE", url: `${place.base}/group-chat/messages`, headers: OWNER });
  assert.equal(cleared.statusCode, 200, cleared.body);
  const [listed] = await get<RequestBody[]>(`${place.base}/requests`, TEAMMATE);
  assert.deepEqual([listed?.id, listed?.state, listed?.question_in_chat, listed?.question], [id, "open", false, "Line one?\nLine two?"]);
  assert.deepEqual(await inboxIds(TEAMMATE, place), [id]);
  const answered = await send("POST", `${place.base}/requests/${id}/answer`, TEAMMATE, { content: "Both." });
  assert.equal(answered.statusCode, 200, answered.body);
  const [answer] = await get<MessageBody[]>(`${place.base}/group-chat/messages`, OWNER);
  assert.deepEqual(
    [answer?.content, answer?.reply_to_seq, answer?.answer_to_request_id, answer?.tagged_agent_ids],
    ["> Line one?\n> Line two?\n\nBoth.", null, id, [place.agentId]],
  );
  assert.deepEqual(await get<RequestBody[]>(`${place.base}/requests`, TEAMMATE), [], "a settled request whose question was cleared leaves the chat's list");
  assert.equal((await getOperatorRequest(db, { guild_id: place.guildId, id }))?.answer, "Both.", "the record keeps the operator's words");
});

test("deleting the asking agent withdraws its open requests and keeps the settled ones", { timeout: 60_000 }, async () => {
  const place = await room();
  const kept = requestId(await ask(place, "teammate-req", "First?", "call_1"));
  assert.equal((await send("POST", `${place.base}/requests/${kept}/answer`, TEAMMATE, { content: "yes" })).statusCode, 200);
  const open = requestId(await ask(place, "teammate-req", "Second?", "call_2"));
  await deleteAgent(db, place.agentId);
  const byId = new Map((await get<RequestBody[]>(`${place.base}/requests`, OWNER)).map((request) => [request.id, request]));
  assert.deepEqual([byId.get(open)?.state, byId.get(open)?.closed_by_name], ["withdrawn", null]);
  assert.deepEqual([byId.get(kept)?.state, byId.get(kept)?.closed_by_name], ["answered", "teammate-req"], "a settled request keeps its authorship");
  assert.deepEqual(await inboxIds(TEAMMATE, place), []);
});

test("a guild the user no longer sees hides its requests and refuses their answer", { timeout: 60_000 }, async () => {
  const place = await room();
  const id = requestId(await ask(place, "teammate-req", "Visible?", "call_1"));
  assert.equal((await get<RequestBody[]>(`${place.base}/requests`, BYSTANDER)).length, 1);
  const hidden = await send("PUT", place.base, OWNER, { visibility: "private" });
  assert.equal(hidden.statusCode, 200, hidden.body);
  assert.equal((await app.inject({ method: "GET", url: `${place.base}/requests`, headers: BYSTANDER })).statusCode, 404);
  assert.equal((await send("POST", `${place.base}/requests/${id}/answer`, BYSTANDER, { content: "x" })).statusCode, 404);
  assert.deepEqual(await inboxIds(TEAMMATE, place), [id], "its operators still see it");
});
