import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { GroupMessageView } from "../../src/db/views.js";
import type { ObjectiveListView, OpenedObjectiveView } from "../../src/objectives/operator.js";
import type { ObjectiveDetailView, ObjectiveRunView, RunObjectiveView, TimelineView } from "../../src/objectives/views.js";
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

let world: ObjectiveWorld;
const changed: string[] = [];
const committed: GroupMessageView[] = [];

before(async () => {
  world = await objectiveWorld("objroutes");
  world.generation.groupChat.observe(async (_guildId, ...[event, data]) => {
    if (event === "guild.objectives.changed" && data.objective_id) {
      changed.push(data.objective_id);
    }
    if (event === "group.message.committed") {
      committed.push(data);
    }
  });
});

after(async () => {
  await world.close();
});

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

function call(method: Method, url: string, headers: Headers, payload?: object) {
  return world.app.inject({ method, url, headers: payload ? { ...headers, ...JSON_BODY } : headers, ...(payload ? { payload } : {}) });
}

async function ok<T>(method: Method, url: string, payload?: object, headers: Headers = OWNER): Promise<T> {
  const response = await call(method, url, headers, payload);
  assert.ok(response.statusCode >= 200 && response.statusCode < 300, `${method} ${url}: ${response.statusCode} ${response.body}`);
  return response.json() as T;
}

async function refused(method: Method, url: string, payload: object | undefined, status: number, headers: Headers = OWNER): Promise<string> {
  const response = await call(method, url, headers, payload);
  assert.equal(response.statusCode, status, `${method} ${url}: ${response.body}`);
  const { detail } = response.json() as { detail: unknown };
  return typeof detail === "string" ? detail : JSON.stringify(detail);
}

async function opened(place: Room, payload: object = {}): Promise<OpenedObjectiveView> {
  return ok<OpenedObjectiveView>("POST", `${place.base}/objectives`, {
    title: "Ship the importer",
    summary: "CSV import for the billing export",
    brief: "Import the March export. Keep the column order.",
    agent_id: place.agentId,
    ...payload,
  });
}

test("New objective opens it, posts its brief to the agent in charge, and cites that message, at once", async () => {
  const place = await world.room();
  const before = committed.length;
  const response = await call("POST", `${place.base}/objectives`, TEAMMATE, {
    title: "Ship the importer",
    summary: "CSV import for the billing export",
    brief: "Import the March export.",
    agent_id: place.agentId,
    operator_user_id: "user_teammate_obj",
  });
  assert.equal(response.statusCode, 201, response.body);
  const { objective, message } = response.json() as OpenedObjectiveView;

  assert.equal(objective.title, "Ship the importer");
  assert.equal(objective.state, "open");
  assert.equal(objective.spec, "");
  assert.equal(objective.spec_version, 1);
  assert.deepEqual(objective.agent, { id: place.agentId, name: place.agentName });
  assert.deepEqual(objective.operator, { user_id: "user_teammate_obj", name: "teammate-obj", on_roster: true });
  assert.deepEqual(objective.created_by, { type: "user", id: "user_teammate_obj", name: "teammate-obj" });
  assert.equal(objective.limits.spec_bytes, 32768);

  assert.equal(message.content, "Import the March export.");
  assert.equal(message.objective_id, objective.id);
  assert.equal(message.author_user_id, "user_teammate_obj");
  assert.deepEqual(message.tagged_agent_ids, [place.agentId], "the message is tagged to the agent in charge alone");
  assert.deepEqual(message.tagged, [place.agentName]);

  assert.equal(objective.brief.length, 1);
  assert.equal(objective.brief[0]?.text, "Import the March export.");
  assert.equal(objective.brief[0]?.source_guild_seq, message.seq);
  assert.equal(objective.brief[0]?.source_in_chat, true);

  assert.deepEqual(committed.slice(before).map((item) => item.seq), [message.seq], "the chat hears of the message");
  assert.ok(changed.includes(objective.id));

  const timeline = await ok<TimelineView>("GET", `${place.base}/objectives/${objective.id}/timeline`);
  assert.deepEqual(timeline.rows.map((row) => row.kind).sort(), ["activity", "message"]);
  const entry = timeline.rows.find((row) => row.kind === "activity");
  assert.ok(entry?.kind === "activity");
  assert.equal(entry.activity.kind, "created");
  assert.equal(entry.activity.source_guild_seq, message.seq);
  assert.deepEqual(entry.activity.actor, { type: "user", id: "user_teammate_obj", name: "teammate-obj" });

  const chat = await ok<{ seen_through_seq: number | null }>("GET", `${place.base}/group-chat`, undefined, TEAMMATE);
  assert.equal(chat.seen_through_seq, message.seq, "the message counts as read by its author");
});

test("a New objective that is refused posts nothing and opens nothing", async () => {
  const place = await world.room();
  const other = await world.room();
  const url = `${place.base}/objectives`;
  const body = { title: "T", summary: "S", brief: "B", agent_id: place.agentId };

  assert.match(await refused("POST", url, { ...body, agent_id: other.agentId }, 422), /agent_id/);
  assert.match(await refused("POST", url, { ...body, operator_user_id: "user_bystander_obj" }, 422), /operator_user_id/);
  assert.match(await refused("POST", url, { ...body, brief: "  " }, 422), /brief is required/);
  assert.match(await refused("POST", url, { ...body, title: "x".repeat(121) }, 422), /title.*120/);
  assert.match(await refused("POST", url, { ...body, title: "two\nlines" }, 422), /one line/);
  assert.match(await refused("POST", url, { ...body, brief: "x".repeat(2049) }, 422), /brief entry would be 2\.1 KB; the limit is 2 KB/);
  await refused("POST", url, { title: "T" }, 422);

  assert.deepEqual(await ok("GET", `${place.base}/group-chat/messages`), []);
  const list = await ok<ObjectiveListView>("GET", url);
  assert.deepEqual(list, { objectives: [], next_before: null, active_count: 0 });
});

test("a guild the caller does not see is 404 on every objective route, and so is another guild's objective", async () => {
  const hidden = await world.room("private");
  const { objective } = await opened(hidden);
  const elsewhere = await world.room();
  const base = `${hidden.base}/objectives`;
  const one = `${base}/${objective.id}`;
  const entry = objective.brief[0]?.id;
  const routes: Array<[Method, string, object?]> = [
    ["GET", base],
    ["POST", base, { title: "T", summary: "S", brief: "B", agent_id: hidden.agentId }],
    ["GET", one],
    ["PATCH", one, { title: "New" }],
    ["PUT", `${one}/spec`, { content: "x", expected_version: 1 }],
    ["POST", `${one}/brief`, { text: "more" }],
    ["PATCH", `${one}/brief/${entry}`, { text: "more" }],
    ["DELETE", `${one}/brief/${entry}`],
    ["POST", `${one}/notes`, { reason: "seen" }],
    ["GET", `${one}/timeline`],
    ["GET", `${one}/runs`],
  ];
  for (const [method, url, payload] of routes) {
    assert.equal(await refused(method, url, payload, 404, BYSTANDER), "guild not found", `${method} ${url}`);
  }
  for (const [method, url, payload] of routes.slice(2)) {
    const moved = url.replace(hidden.base, elsewhere.base);
    assert.match(await refused(method, moved, payload, 404), /^objective not found$/, `${method} ${moved}`);
  }
  assert.equal(await refused("GET", `/api/runs/${hidden.runId}/objectives`, undefined, 404, BYSTANDER), "run not found");
  assert.deepEqual(await ok("GET", `/api/runs/${hidden.runId}/objectives`), []);
  const untouched = await ok<ObjectiveDetailView>("GET", one);
  assert.equal(untouched.title, "Ship the importer");
  assert.equal(untouched.brief.length, 1);

  // Anyone who sees the guild writes: an organisation member who is no operator of an org-visible guild posts there too.
  const shown = await opened(elsewhere);
  const written = await ok<ObjectiveDetailView>("PATCH", `${elsewhere.base}/objectives/${shown.objective.id}`, { summary: "By a member" }, BYSTANDER);
  assert.equal(written.summary, "By a member");
});

test("an operator changes the header, with each change in the activity", async () => {
  const place = await world.room();
  const { objective } = await opened(place);
  const one = `${place.base}/objectives/${objective.id}`;

  const renamed = await ok<ObjectiveDetailView>("PATCH", one, {
    title: "Ship the CSV importer",
    agent_id: place.peer.agentId,
    operator_user_id: "user_teammate_obj",
    add_links: [{ label: "PR", url: "https://example.com/pr/1" }],
    reason: "Scope narrowed",
  });
  assert.equal(renamed.title, "Ship the CSV importer");
  assert.equal(renamed.agent.id, place.peer.agentId);
  assert.equal(renamed.operator?.user_id, "user_teammate_obj");
  assert.deepEqual(renamed.links, [{ label: "PR", url: "https://example.com/pr/1" }]);

  const cleared = await ok<ObjectiveDetailView>("PATCH", one, { operator_user_id: null, remove_links: ["https://example.com/pr/1"] });
  assert.equal(cleared.operator, null);
  assert.deepEqual(cleared.links, []);

  assert.match(await refused("PATCH", one, { state: "blocked" }, 422), /waiting_on/);
  const blocked = await ok<ObjectiveDetailView>("PATCH", one, { state: "blocked", waiting_on: { agent_id: place.agentId } });
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.state_before_blocked, "open");
  assert.deepEqual(blocked.waiting_on, { kind: "agent", agent_id: place.agentId, agent_name: place.agentName });
  const waiting = await ok<ObjectiveDetailView>("PATCH", one, { waiting_on: { text: "the vendor's reply" } });
  assert.deepEqual(waiting.waiting_on, { kind: "other", text: "the vendor's reply" });
  const done = await ok<ObjectiveDetailView>("PATCH", one, { state: "done" });
  assert.equal(done.waiting_on, null);
  assert.notEqual(done.closed_at, null);

  assert.match(await refused("PATCH", one, { state: "paused" }, 422), /state/);
  assert.match(await refused("PATCH", one, { state: "open", waiting_on: { text: "a", agent_id: place.agentId } }, 422), /exactly one/);
  assert.match(await refused("PATCH", one, { add_links: [{ label: "x", url: "javascript:alert(1)" }] }, 422), /http/);
  assert.match(await refused("PATCH", one, { summary: "x".repeat(301) }, 422), /summary would be 301 bytes; the limit is 200 bytes/);
  assert.match(await refused("PATCH", one, { operator_user_id: "user_bystander_obj" }, 422), /operator_user_id/);
  await refused("PATCH", one, { title: 5 }, 422);

  const timeline = await ok<TimelineView>("GET", `${one}/timeline?show=changes`);
  const kinds = timeline.rows.map((row) => (row.kind === "activity" ? row.activity.kind : "message"));
  assert.deepEqual(kinds, ["updated", "updated", "updated", "updated", "updated", "created"]);
  const first = timeline.rows.at(-2);
  assert.ok(first?.kind === "activity");
  assert.equal(first.activity.reason, "Scope narrowed");
  assert.equal(first.activity.run_id, null);
});

test("the spec is replaced from the version it was made from, and a stale write is a 409", async () => {
  const place = await world.room();
  const { objective } = await opened(place);
  const url = `${place.base}/objectives/${objective.id}/spec`;

  const written = await ok<ObjectiveDetailView>("PUT", url, { content: "# Plan\n\nOne.", expected_version: 1 });
  assert.equal(written.spec, "# Plan\n\nOne.");
  assert.equal(written.spec_version, 2);
  assert.equal(written.spec_bytes, 12);
  assert.deepEqual(written.revisions.map((revision) => [revision.version, revision.content]), [[1, ""]]);
  assert.equal(written.revisions[0]?.replaced_by.name, "operator");

  assert.equal(await refused("PUT", url, { content: "# Plan\n\nTwo.", expected_version: 1 }, 409), "version conflict");
  await refused("PUT", url, { content: "# Plan\n\nTwo." }, 422);
  assert.match(await refused("PUT", url, { content: "x".repeat(32769), expected_version: 2 }, 422), /spec would be 32\.1 KB; the limit is 32 KB/);
  const kept = await ok<ObjectiveDetailView>("GET", `${place.base}/objectives/${objective.id}`);
  assert.equal(kept.spec, "# Plan\n\nOne.");
  assert.equal(kept.spec_version, 2);
});

test("brief entries are added, edited and removed, each keeping who wrote it", async () => {
  const place = await world.room();
  const { objective, message } = await opened(place);
  const one = `${place.base}/objectives/${objective.id}`;

  const added = await ok<ObjectiveDetailView>("POST", `${one}/brief`, { text: "Also keep the header row.", source_guild_seq: message.seq }, TEAMMATE);
  assert.equal(added.brief.length, 2);
  const entry = added.brief[1];
  assert.ok(entry);
  assert.equal(entry.created_by.name, "teammate-obj");
  assert.equal(entry.source_guild_seq, message.seq);

  const edited = await ok<ObjectiveDetailView>("PATCH", `${one}/brief/${entry.id}`, { text: "Keep the header row." });
  assert.equal(edited.brief[1]?.text, "Keep the header row.");
  assert.equal(edited.brief[1]?.created_by.name, "teammate-obj");
  assert.equal(edited.brief[1]?.updated_by.name, "operator");

  assert.match(await refused("POST", `${one}/brief`, { text: "x", source_guild_seq: 999 }, 422), /source/);
  assert.match(await refused("POST", `${one}/brief`, { text: "" }, 422), /text/);
  assert.match(await refused("PATCH", `${one}/brief/nope`, { text: "x" }, 404), /entry/);

  const removed = await ok<ObjectiveDetailView>("DELETE", `${one}/brief/${entry.id}`);
  assert.equal(removed.brief.length, 1);
  await refused("DELETE", `${one}/brief/${entry.id}`, undefined, 404);
});

test("a note needs its line, and lands in the activity", async () => {
  const place = await world.room();
  const { objective } = await opened(place);
  const one = `${place.base}/objectives/${objective.id}`;
  assert.match(await refused("POST", `${one}/notes`, { reason: " " }, 422), /reason/);
  assert.match(await refused("POST", `${one}/notes`, { reason: "x".repeat(201) }, 422), /reason would be 201 bytes; the limit is 200 bytes/);
  const response = await call("POST", `${one}/notes`, OWNER, { reason: "Waiting on legal" });
  assert.equal(response.statusCode, 201, response.body);
  const timeline = await ok<TimelineView>("GET", `${one}/timeline?show=changes`);
  const newest = timeline.rows[0];
  assert.ok(newest?.kind === "activity");
  assert.equal(newest.activity.kind, "note");
  assert.equal(newest.activity.reason, "Waiting on legal");
});

test("the timeline merges activity and linked messages newest first, and pages without losing or repeating a row", async () => {
  const place = await world.room();
  const { objective } = await opened(place);
  const one = `${place.base}/objectives/${objective.id}`;
  for (let index = 0; index < 30; index += 1) {
    await ok("POST", `${one}/notes`, { reason: `note ${index}` });
    const posted = await call("POST", `${place.base}/group-chat/messages`, OWNER, { content: `message ${index}`, objective_id: objective.id });
    assert.equal(posted.statusCode, 202, posted.body);
  }
  await ok("POST", `${place.base}/group-chat/messages`, { content: "about something else" });

  const keyOf = (row: TimelineView["rows"][number]): string =>
    row.kind === "activity" ? `a:${row.activity.id}` : `m:${row.message.id}`;
  const read = async (show: string): Promise<TimelineView["rows"]> => {
    const rows: TimelineView["rows"] = [];
    let before: string | null = null;
    do {
      const query: string = before === null ? `?show=${show}` : `?show=${show}&before=${before}`;
      const page: TimelineView = await ok<TimelineView>("GET", `${one}/timeline${query}`);
      assert.ok(page.rows.length <= 50);
      rows.push(...page.rows);
      before = page.next_before;
    } while (before !== null);
    return rows;
  };

  const all = await read("all");
  assert.equal(all.length, 62, "30 notes, 30 messages, the brief's message, and the created entry");
  assert.equal(new Set(all.map(keyOf)).size, 62);
  const times = all.map((row) => Date.parse(row.created_at));
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
  assert.ok(all.every((row) => row.kind !== "message" || row.message.objective_id === objective.id));

  assert.equal((await read("changes")).length, 31);
  const messages = await read("messages");
  assert.equal(messages.length, 31);
  assert.ok(messages.every((row) => row.kind === "message"));

  assert.match(await refused("GET", `${one}/timeline?before=nonsense`, undefined, 422), /before/);
  await refused("GET", `${one}/timeline?show=everything`, undefined, 422);

  // Clearing the chat removes the messages and leaves the activity, whose cited message is no longer in the chat.
  await ok("DELETE", `${place.base}/group-chat/messages`);
  const after = await read("all");
  assert.equal(after.length, 31);
  const created = after.at(-1);
  assert.ok(created?.kind === "activity");
  assert.equal(created.activity.source_in_chat, false);
  assert.notEqual(created.activity.source_guild_seq, null);
});

test("the list filters by state, counts the active ones, and pages", async () => {
  const place = await world.room();
  const first = await opened(place, { title: "First" });
  const second = await opened(place, { title: "Second" });
  const third = await opened(place, { title: "Third" });
  await ok("PATCH", `${place.base}/objectives/${first.objective.id}`, { state: "done" });
  await ok("PATCH", `${place.base}/objectives/${second.objective.id}`, { state: "in_review" });
  const url = `${place.base}/objectives`;
  const titles = async (query: string): Promise<string[]> =>
    (await ok<ObjectiveListView>("GET", `${url}${query}`)).objectives.map((objective) => objective.title);

  assert.deepEqual(await titles(""), ["Second", "First", "Third"], "every objective, the most recently changed first");
  assert.deepEqual(await titles("?state=active"), ["Second", "Third"]);
  assert.deepEqual(await titles("?state=closed"), ["First"]);
  assert.deepEqual(await titles("?state=all"), ["Second", "First", "Third"]);
  assert.deepEqual(await titles("?state=in_review"), ["Second"]);
  assert.equal((await ok<ObjectiveListView>("GET", `${url}?state=closed`)).active_count, 2);
  assert.match(await refused("GET", `${url}?state=paused`, undefined, 422), /state/);
  assert.match(await refused("GET", `${url}?before=nonsense`, undefined, 422), /before/);
  assert.equal(third.objective.state, "open");
});

test("the runs linked to an objective are listed with their agent and cost, and a run names its objectives", async () => {
  const place = await world.room();
  const id = createdId(await world.call(place, "objective_create", { title: "Ship it", summary: "S", reason: "asked" }));
  await world.call(place, "objective_note", { id, reason: "picked up" }, place.peer);
  const one = `${place.base}/objectives/${id}`;

  const runs = await ok<ObjectiveRunView[]>("GET", `${one}/runs`);
  assert.deepEqual(runs.map((run) => run.run_id).sort(), [place.runId, place.peer.runId].sort());
  const mine = runs.find((run) => run.run_id === place.runId);
  assert.equal(mine?.agent_id, place.agentId);
  assert.equal(mine?.agent_name, place.agentName);
  assert.equal(typeof mine?.status, "string");
  assert.ok(mine && "cost_usd" in mine);

  const objectives = await ok<RunObjectiveView[]>("GET", `/api/runs/${place.runId}/objectives`);
  assert.deepEqual(objectives.map((objective) => [objective.id, objective.title]), [[id, "Ship it"]]);
  await refused("GET", `/api/runs/r_missing/objectives`, undefined, 404);

  const detail = await ok<ObjectiveDetailView>("GET", one);
  assert.deepEqual(detail.created_by, { type: "agent", id: place.agentId, name: place.agentName });
  const timeline = await ok<TimelineView>("GET", `${one}/timeline`);
  const note = timeline.rows[0];
  assert.ok(note?.kind === "activity");
  assert.equal(note.activity.run_id, place.peer.runId);
  assert.notEqual(note.activity.tool_call_id, null);
});

test("an operator blocks an objective on a request asked for it, and the answer ends the wait", async () => {
  const place = await world.room();
  const { objective } = await opened(place);
  const one = `${place.base}/objectives/${objective.id}`;
  const asked = await world.call(place, "group_post", { content: "Which region?", request_answer_from: "teammate-obj", objective_id: objective.id });
  const requestId = /request_id=(\S+)/.exec(asked.text)?.[1];
  assert.ok(requestId, asked.text);
  const unrelated = await world.call(place, "group_post", { content: "Which colour?", request_answer_from: "teammate-obj" });
  const otherRequest = /request_id=(\S+)/.exec(unrelated.text)?.[1];

  assert.match(await refused("PATCH", one, { state: "blocked", waiting_on: { request_id: otherRequest } }, 422), /request/);
  const blocked = await ok<ObjectiveDetailView>("PATCH", one, { state: "blocked", waiting_on: { request_id: requestId } });
  assert.deepEqual(blocked.waiting_on, { kind: "request", request_id: requestId });

  await ok("POST", `${place.base}/requests/${requestId}/answer`, { content: "EU first" }, TEAMMATE);
  const resumed = await ok<ObjectiveDetailView>("GET", one);
  assert.equal(resumed.state, "open");
  assert.equal(resumed.waiting_on, null);
  const timeline = await ok<TimelineView>("GET", `${one}/timeline`);
  const kinds = timeline.rows.slice(0, 2).map((row) => (row.kind === "activity" ? row.activity.kind : "message"));
  assert.deepEqual(kinds.sort(), ["message", "wait_ended"]);
});
