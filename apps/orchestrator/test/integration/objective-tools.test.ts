import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { JsonObject } from "../../src/lib/json.js";
import { createdId, JSON_BODY, objectiveWorld, OWNER, type ObjectiveWorld, type Room } from "../helpers/objectives.js";

let world: ObjectiveWorld;
const changed: Array<{ guildId: string; objectiveId: string | undefined }> = [];

before(async () => {
  world = await objectiveWorld("objtools");
  world.generation.groupChat.observe(async (guildId, ...[event, data]) => {
    if (event === "guild.objectives.changed") {
      changed.push({ guildId, objectiveId: data.objective_id });
    }
  });
});

after(async () => {
  await world.close();
});

const CREATE = { title: "Ship the importer", summary: "CSV import for contacts", reason: "the operator asked for it" };

async function open(place: Room, extra: Record<string, string | number> = {}): Promise<string> {
  return createdId(await world.call(place, "objective_create", { ...CREATE, ...extra }));
}

async function count(table: string, objectiveId: string): Promise<number> {
  const result = await world.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE objective_id = $1`, [objectiveId]);
  return result.rows[0]?.n ?? 0;
}

async function kinds(objectiveId: string): Promise<string[]> {
  const result = await world.db.query<{ kind: string }>(
    `SELECT kind FROM objective_activity WHERE objective_id = $1 ORDER BY created_at, id`,
    [objectiveId],
  );
  return result.rows.map((row) => row.kind);
}

test("an agent opens an objective it is in charge of, and any agent of the guild reads it whole", async () => {
  const place = await world.room();
  const spec = "## Approach\n\nParse with the streaming reader.\n";
  const created = await world.call(place, "objective_create", { ...CREATE, brief: "Import contacts from a CSV file.", spec });
  assert.equal(created.error, null, created.text);
  const id = createdId(created);
  assert.match(id, /^obj_/);
  assert.deepEqual(created.text.split("\n").slice(1), [
    "title: 17 of 120 bytes",
    "summary: 23 of 200 bytes",
    "brief: 0.1 of 8 KB in 1 of 20 entries",
    "spec: 0.1 of 32 KB",
    "spec version: 1",
  ]);
  assert.equal(created.maxBytes, 256 * 1024, "an objective tool's result is cut at the highest cap");
  assert.deepEqual(changed.at(-1), { guildId: place.guildId, objectiveId: id });

  const read = await world.call(place, "objective_get", { id }, place.peer);
  assert.equal(read.error, null, read.text);
  assert.equal(read.truncated, false);
  const lines = read.text.split("\n");
  assert.deepEqual(lines.slice(0, 7), [
    `objective ${id}`,
    "title: Ship the importer",
    "summary: CSV import for contacts",
    "state: open",
    "waiting on: (none)",
    `in charge: ${place.agentName}`,
    "operator: (none)",
  ]);
  assert.match(read.text, /\nlinks: 0 of 20\n/);
  assert.match(read.text, new RegExp(`\\n- entry obrf_\\S+ by agent ${place.agentName} at \\S+\\nImport contacts from a CSV file\\.\\n`));
  assert.match(read.text, new RegExp(`\\n- \\S+ created by agent ${place.agentName}\\n  changed: title: Ship the importer\\n  reason: the operator asked for it\\n`));
  assert.ok(read.text.endsWith(`spec version: 1\nspec: 0.1 of 32 KB, as written from the next line to the end\n${spec}`), read.text);

  assert.deepEqual(await kinds(id), ["created"]);
  const linked = await world.db.query(`SELECT run_id FROM objective_runs WHERE objective_id = $1`, [id]);
  assert.deepEqual(linked.rows, [{ run_id: place.runId }], "the run that wrote is linked, the one that read is not");
  const entry = await world.db.query(`SELECT actor_type, actor_id, run_id, tool_call_id IS NOT NULL AS called FROM objective_activity WHERE objective_id = $1`, [id]);
  assert.deepEqual(entry.rows, [{ actor_type: "agent", actor_id: place.agentId, run_id: place.runId, called: true }]);
});

test("an objective that is refused is not opened", async () => {
  const place = await world.room();
  const before = changed.length;
  const refusals: Array<[Record<string, string | number>, RegExp]> = [
    [{ reason: "  " }, /reason is required/],
    [{ title: "é".repeat(61) }, /title would be 122 bytes; the limit is 120 bytes and it is 0 bytes now\. Condense the title and write again\./],
    [{ summary: "one\ntwo" }, /summary is one line/],
    [{ spec: "x".repeat(32 * 1024 + 1) }, /spec would be 32\.1 KB; the limit is 32 KB and it is 0 KB now\. Condense the spec and write again\./],
    [{ brief: "x".repeat(2049) }, /brief entry would be 2\.1 KB; the limit is 2 KB/],
    [{ source: 99 }, /source: this guild's chat has no message with seq 99/],
  ];
  for (const [extra, expected] of refusals) {
    const answer = await world.call(place, "objective_create", { ...CREATE, ...extra });
    assert.match(answer.text, expected);
    assert.ok(answer.error, answer.text);
  }
  const missing = await world.call(place, "objective_create", { title: "t", summary: "s" });
  assert.match(missing.text, /reason/);
  const listed = await world.call(place, "objective_list", {});
  assert.deepEqual(JSON.parse(listed.text), { objectives: [], next_before: null });
  assert.equal(changed.length, before);
});

test("a call sent twice is two writes", async () => {
  const place = await world.room();
  const first = await open(place);
  const second = await open(place);
  assert.notEqual(first, second);
  const listed = JSON.parse((await world.call(place, "objective_list", {})).text);
  assert.equal(listed.objectives.length, 2);
});

test("the brief takes entries, edits, and removals, within its limits", async () => {
  const place = await world.room();
  const id = await open(place);
  const added = await world.call(place, "objective_brief_write", { id, action: "add", reason: "the ask", text: "Import contacts." });
  assert.equal(added.error, null, added.text);
  const entry = /brief entry (obrf_\S+): added/.exec(added.text)?.[1];
  assert.ok(entry, added.text);
  assert.deepEqual(added.text.split("\n"), [`objective ${id}`, `brief entry ${entry}: added`, "brief: 0.1 of 8 KB in 1 of 20 entries"]);

  const edited = await world.call(place, "objective_brief_write", { id, action: "edit", reason: "the ask grew", entry, text: "Import contacts and companies." }, place.peer);
  assert.deepEqual(edited.text.split("\n"), [`objective ${id}`, `brief entry ${entry}: changed`, "brief: 0.1 of 8 KB in 1 of 20 entries"]);
  const row = await world.db.query(`SELECT text, created_by_id, updated_by_id FROM objective_brief_entries WHERE id = $1`, [entry]);
  assert.deepEqual(row.rows, [{ text: "Import contacts and companies.", created_by_id: place.agentId, updated_by_id: place.peer.agentId }]);
  const read = await world.call(place, "objective_get", { id });
  assert.match(read.text, new RegExp(`- entry ${entry} by agent ${place.agentName} at \\S+, changed last by agent ${place.peer.agentName} at \\S+\\nImport contacts and companies\\.`));
  assert.doesNotMatch(read.text, /Import contacts\.\n/, "the text an entry held is shown in the app only");

  const same = await world.call(place, "objective_brief_write", { id, action: "edit", reason: "again", entry, text: "Import contacts and companies." });
  assert.match(same.text, /nothing changed/);
  for (const [args, expected] of [
    [{ action: "add" }, /text is required to add an entry/],
    [{ action: "edit", text: "x" }, /entry is required to edit an entry/],
    [{ action: "remove", entry: "obrf_none" }, /brief entry obrf_none not found/],
    [{ action: "add", text: "x".repeat(2049) }, /brief entry would be 2\.1 KB/],
    [{ action: "drop", entry }, /action/],
  ] as const) {
    const refused = await world.call(place, "objective_brief_write", { id, reason: "r", ...args });
    assert.match(refused.text, expected);
    assert.ok(refused.error);
  }
  assert.deepEqual(await kinds(id), ["created", "brief_changed", "brief_changed"]);

  for (let index = 0; index < 3; index += 1) {
    const big = await world.call(place, "objective_brief_write", { id, action: "add", reason: "fill", text: "x".repeat(2048) });
    assert.equal(big.error, null, big.text);
  }
  const past = await world.call(place, "objective_brief_write", { id, action: "add", reason: "fill", text: "x".repeat(2048) });
  assert.match(past.text, /brief would be 8\.1 KB; the limit is 8 KB and it is 6\.1 KB now\. Condense the brief: merge entries, or move detail to the spec, and write again\./);

  const removed = await world.call(place, "objective_brief_write", { id, action: "remove", reason: "merged", entry });
  assert.deepEqual(removed.text.split("\n"), [`objective ${id}`, `brief entry ${entry}: removed`, "brief: 6 of 8 KB in 3 of 20 entries"]);
  const values = await world.db.query<{ values: unknown }>(
    `SELECT values FROM objective_activity WHERE objective_id = $1 AND kind = 'brief_changed' ORDER BY created_at DESC, id DESC LIMIT 1`,
    [id],
  );
  assert.deepEqual(values.rows[0]?.values, { kind: "brief_changed", action: "remove", entry_id: entry, before: "Import contacts and companies.", after: null });

  const other = await open(place);
  for (let index = 0; index < 20; index += 1) {
    assert.equal((await world.call(place, "objective_brief_write", { id: other, action: "add", reason: "fill", text: `entry ${index}` })).error, null);
  }
  const twentyFirst = await world.call(place, "objective_brief_write", { id: other, action: "add", reason: "fill", text: "one more" });
  assert.match(twentyFirst.text, /brief entries would be 21; the limit is 20 and there are 20 now\. Merge entries of the brief and write again\./);
  assert.equal(await count("objective_brief_entries", other), 20);
});

test("the spec is written one passage at a time or whole, and each change keeps the text it replaces", async () => {
  const place = await world.room();
  const id = await open(place, { spec: "one two three two" });

  const passage = await world.call(place, "objective_spec_write", { id, reason: "number it", old_text: "one", new_text: "1" });
  assert.deepEqual(passage.text.split("\n"), [`objective ${id}`, "spec version: 1 → 2", "spec: 0.1 of 32 KB"]);
  for (const [oldText, expected] of [
    ["four", /old_text occurs 0 times in the spec; it must occur exactly once/],
    ["two", /old_text occurs 2 times in the spec; it must occur exactly once/],
  ] as const) {
    const refused = await world.call(place, "objective_spec_write", { id, reason: "r", old_text: oldText, new_text: "x" });
    assert.match(refused.text, expected);
    assert.ok(refused.error);
  }

  const stale = await world.call(place, "objective_spec_write", { id, reason: "rewrite", content: "rewritten", expected_version: 1 });
  assert.match(stale.text, /the spec is at version 2, not 1\. Read the objective again and write from version 2\./);
  const whole = await world.call(place, "objective_spec_write", { id, reason: "rewrite", content: "rewritten", expected_version: 2 }, place.peer);
  assert.deepEqual(whole.text.split("\n"), [`objective ${id}`, "spec version: 2 → 3", "spec: 0.1 of 32 KB"]);
  const again = await world.call(place, "objective_spec_write", { id, reason: "rewrite", content: "rewritten", expected_version: 2 });
  assert.match(again.text, /nothing changed/, "the same text again changes nothing, whatever version it names");

  for (const [args, expected] of [
    [{ old_text: "a" }, /new_text is required to replace a passage/],
    [{ content: "a" }, /expected_version is required to replace the whole spec/],
    [{ old_text: "a", new_text: "b", content: "c", expected_version: 3 }, /give old_text with new_text to replace one passage, or content with expected_version/],
    [{}, /give old_text with new_text to replace one passage, or content with expected_version/],
    [{ content: "x".repeat(32 * 1024 + 1), expected_version: 3 }, /spec would be 32\.1 KB; the limit is 32 KB and it is 0\.1 KB now\. Condense the spec and write again\./],
  ] as const) {
    const refused = await world.call(place, "objective_spec_write", { id, reason: "r", ...args });
    assert.match(refused.text, expected);
    assert.ok(refused.error);
  }

  const revisions = await world.db.query(
    `SELECT version, content_text, replaced_by_id FROM objective_spec_revisions WHERE objective_id = $1 ORDER BY version`,
    [id],
  );
  assert.deepEqual(revisions.rows, [
    { version: 1, content_text: "one two three two", replaced_by_id: place.agentId },
    { version: 2, content_text: "1 two three two", replaced_by_id: place.peer.agentId },
  ]);
  assert.deepEqual(await kinds(id), ["created", "spec_changed", "spec_changed"]);
  const live = await world.db.query(`SELECT spec_text, spec_version FROM objectives WHERE id = $1`, [id]);
  assert.deepEqual(live.rows, [{ spec_text: "rewritten", spec_version: 3 }]);

  for (let version = 3; version < 55; version += 1) {
    const next = await world.call(place, "objective_spec_write", { id, reason: "revise", content: `text ${version}`, expected_version: version });
    assert.equal(next.error, null, next.text);
  }
  const kept = await world.db.query<{ n: number; oldest: number }>(
    `SELECT count(*)::int AS n, min(version)::int AS oldest FROM objective_spec_revisions WHERE objective_id = $1`,
    [id],
  );
  assert.deepEqual(kept.rows, [{ n: 50, oldest: 5 }]);
});

test("a spec is read as written, and a passage that holds a secret's value is returned redacted", async () => {
  const place = await world.room();
  const spec = 'Use <b>tags</b> & "quotes"\n\ttabs and the key sk-live-123456 here';
  const id = await open(place, { spec });
  const plain = await world.call(place, "objective_get", { id });
  assert.ok(plain.text.endsWith(`\n${spec}`));
  const redacted = await world.call(place, "objective_get", { id }, { ...place, secrets: { API_KEY: "sk-live-123456" } });
  assert.doesNotMatch(redacted.text, /sk-live-123456/);
  const stored = await world.db.query(`SELECT spec_text FROM objectives WHERE id = $1`, [id]);
  assert.deepEqual(stored.rows, [{ spec_text: spec }], "the text is stored as written");
});

test("an update changes the title, the summary, the people, and the links, and answers with each value before and after", async () => {
  const place = await world.room();
  const id = await open(place);
  const updated = await world.call(place, "objective_update", {
    id,
    reason: "handing over",
    title: "Ship the contact importer",
    summary: "CSV import for contacts",
    agent: `@${place.peer.agentName}`,
    operator: "teammate-obj",
    add_links: [{ label: "PR", url: "https://example.com/pr/1" }],
  });
  assert.equal(updated.error, null, updated.text);
  assert.deepEqual(updated.text.split("\n"), [
    `objective ${id}`,
    "title: Ship the importer → Ship the contact importer",
    `agent: ${place.agentName} → ${place.peer.agentName}`,
    "operator: (none) → teammate-obj",
    "link: (none) → PR https://example.com/pr/1",
    "title: 25 of 120 bytes",
    "links: 1 of 20",
  ]);
  const read = await world.call(place, "objective_get", { id });
  assert.match(read.text, new RegExp(`\\nin charge: ${place.peer.agentName}\\noperator: teammate-obj\\n`));
  assert.match(read.text, /\nlinks: 1 of 20\n- PR https:\/\/example\.com\/pr\/1\n/);

  const same = await world.call(place, "objective_update", { id, reason: "again", title: "Ship the contact importer", agent: place.peer.agentName });
  assert.match(same.text, /nothing changed/);
  const relabelled = await world.call(place, "objective_update", {
    id,
    reason: "tidy links",
    add_links: [{ label: "Pull request", url: "https://example.com/pr/1" }],
    remove_links: ["https://example.com/unknown"],
  });
  assert.deepEqual(relabelled.text.split("\n"), [
    `objective ${id}`,
    "link: PR https://example.com/pr/1 → Pull request https://example.com/pr/1",
    "links: 1 of 20",
  ]);
  const refusedUpdates: Array<[JsonObject, RegExp]> = [
    [{ agent: "nobody" }, new RegExp(`agent: nobody is not an agent of this guild\\. Agents of this guild: .*${place.agentName}`)],
    [{ operator: "bystander-obj" }, /operator: bystander-obj is not an operator of this guild\. Operators of this guild: /],
    [{ add_links: [{ label: "x", url: "javascript:alert(1)" }] }, /link URL must be an http or https URL/],
    [{ add_links: [{ label: "x", url: "ftp://example.com/file" }] }, /link URL must be an http or https URL/],
    [{ state: "paused" }, /state must be one of open, blocked, in_review, done, cancelled/],
    [{ title: "x".repeat(121) }, /title would be 121 bytes; the limit is 120 bytes and it is 25 bytes now/],
  ];
  for (const [args, expected] of refusedUpdates) {
    const refused = await world.call(place, "objective_update", { id, reason: "r", ...args });
    assert.match(refused.text, expected);
    assert.ok(refused.error);
  }
  const many = Array.from({ length: 20 }, (_, index) => ({ label: `l${index}`, url: `https://example.com/${index}` }));
  const past = await world.call(place, "objective_update", { id, reason: "r", add_links: many });
  assert.match(past.text, /links would be 21; the limit is 20 and there are 1 now\. Remove the links that no longer matter and write again\./);
  assert.deepEqual(await kinds(id), ["created", "updated", "updated"], "a refused write and one that changes nothing write no entry");
});

test("a state follows any other, a blocked objective names what it waits on, and only an active one is blocked", async () => {
  const place = await world.room();
  const id = await open(place);
  const state = async () => (await world.db.query(`SELECT state, state_before_blocked, waiting_kind, waiting_agent_id, waiting_text, closed_at IS NOT NULL AS closed FROM objectives WHERE id = $1`, [id])).rows[0];

  const bare = await world.call(place, "objective_update", { id, reason: "r", state: "blocked" });
  assert.match(bare.text, /blocked requires waiting_on/);
  const both = await world.call(place, "objective_update", { id, reason: "r", state: "blocked", waiting_on: { agent: place.peer.agentName, text: "x" } });
  assert.match(both.text, /waiting_on names exactly one of request_id, agent, and text/);
  const loose = await world.call(place, "objective_update", { id, reason: "r", waiting_on: { text: "the vendor" } });
  assert.match(loose.text, /waiting_on goes with the state blocked/);
  const unknown = await world.call(place, "objective_update", { id, reason: "r", state: "blocked", waiting_on: { request_id: "req_none" } });
  assert.match(unknown.text, /waiting_on: this guild has no request req_none/);

  const review = await world.call(place, "objective_update", { id, reason: "delivered", state: "in_review" });
  assert.deepEqual(review.text.split("\n"), [`objective ${id}`, "state: open → in_review"]);
  const blocked = await world.call(place, "objective_update", { id, reason: "needs the build", state: "blocked", waiting_on: { agent: place.peer.agentName } });
  assert.deepEqual(blocked.text.split("\n"), [
    `objective ${id}`,
    "state: in_review → blocked",
    `waiting_on: (none) → agent ${place.peer.agentName}`,
  ]);
  assert.deepEqual(await state(), {
    state: "blocked",
    state_before_blocked: "in_review",
    waiting_kind: "agent",
    waiting_agent_id: place.peer.agentId,
    waiting_text: null,
    closed: false,
  });
  const moved = await world.call(place, "objective_update", { id, reason: "now the vendor", waiting_on: { text: "the vendor's reply" } });
  assert.deepEqual(moved.text.split("\n"), [`objective ${id}`, `waiting_on: agent ${place.peer.agentName} → the vendor's reply`]);
  assert.deepEqual(await state(), {
    state: "blocked",
    state_before_blocked: "in_review",
    waiting_kind: "other",
    waiting_agent_id: null,
    waiting_text: "the vendor's reply",
    closed: false,
  });
  const read = await world.call(place, "objective_get", { id });
  assert.match(read.text, /\nstate: blocked \(returns to in_review\)\nwaiting on: the vendor's reply\n/);

  const done = await world.call(place, "objective_update", { id, reason: "accepted", state: "done" });
  assert.deepEqual(done.text.split("\n"), [`objective ${id}`, "state: blocked → done", "waiting_on: the vendor's reply → (none)"]);
  assert.deepEqual(await state(), { state: "done", state_before_blocked: null, waiting_kind: null, waiting_agent_id: null, waiting_text: null, closed: true });
  const late = await world.call(place, "objective_update", { id, reason: "r", state: "blocked", waiting_on: { text: "x" } });
  assert.match(late.text, /only an active objective can be blocked; this one is done/);
  const reopened = await world.call(place, "objective_update", { id, reason: "not accepted after all", state: "open" });
  assert.deepEqual(reopened.text.split("\n"), [`objective ${id}`, "state: done → open"]);
  assert.equal((await state())?.closed, false);
  const long = await world.call(place, "objective_update", { id, reason: "r", state: "blocked", waiting_on: { text: "x".repeat(201) } });
  assert.match(long.text, /waiting_on text would be 201 bytes; the limit is 200 bytes/);
});

test("a wait on an agent that is deleted stays, and the objective keeps the names of its deleted agents", async () => {
  const place = await world.room();
  const id = await open(place, { title: "Waits on the builder" });
  await world.call(place, "objective_update", { id, reason: "needs the build", state: "blocked", waiting_on: { agent: place.peer.agentName } });
  const deleted = await world.app.inject({ method: "DELETE", url: `/api/agents/${place.peer.agentId}`, headers: OWNER });
  assert.ok(deleted.statusCode < 300, deleted.body);
  const read = await world.call(place, "objective_get", { id });
  assert.match(read.text, new RegExp(`\\nstate: blocked \\(returns to open\\)\\nwaiting on: agent ${place.peer.agentName} \\(deleted\\)\\n`));
  const row = await world.db.query(`SELECT waiting_agent_id, waiting_agent_name FROM objectives WHERE id = $1`, [id]);
  assert.deepEqual(row.rows, [{ waiting_agent_id: null, waiting_agent_name: place.peer.agentName }]);
  assert.deepEqual(await kinds(id), ["created", "updated"], "nothing is written to an objective when an agent is deleted");
});

test("a note adds a line and changes nothing else", async () => {
  const place = await world.room();
  const id = await open(place);
  const before = await world.db.query(`SELECT updated_at FROM objectives WHERE id = $1`, [id]);
  const noted = await world.call(place, "objective_note", { id, reason: "the vendor confirmed the format by phone" }, place.peer);
  assert.deepEqual(noted.text.split("\n"), [`objective ${id}`, "note added"]);
  const twice = await world.call(place, "objective_note", { id, reason: "the vendor confirmed the format by phone" }, place.peer);
  assert.equal(twice.error, null);
  assert.deepEqual(await kinds(id), ["created", "note", "note"]);
  assert.deepEqual((await world.db.query(`SELECT updated_at FROM objectives WHERE id = $1`, [id])).rows, before.rows);
  const read = await world.call(place, "objective_get", { id });
  assert.match(read.text, new RegExp(`- \\S+ note by agent ${place.peer.agentName}\\n  reason: the vendor confirmed the format by phone\\n`));
  const long = await world.call(place, "objective_note", { id, reason: "x".repeat(201) });
  assert.match(long.text, /reason would be 201 bytes; the limit is 200 bytes/);
  const linked = await world.db.query(`SELECT run_id FROM objective_runs WHERE objective_id = $1 ORDER BY run_id`, [id]);
  assert.deepEqual(linked.rows.map((row) => row.run_id).sort(), [place.runId, place.peer.runId].sort());
});

test("a write cites a message of the guild's chat as its source, and an unknown one is refused", async () => {
  const place = await world.room();
  const posted = await world.app.inject({
    method: "POST",
    url: `${place.base}/group-chat/messages`,
    headers: { ...OWNER, ...JSON_BODY },
    payload: { content: "please import the contacts" },
  });
  assert.ok(posted.statusCode < 300, posted.body);
  const seq = Number(posted.json().seq);
  const id = await open(place, { source: seq, brief: "Import the contacts." });
  const refused = await world.call(place, "objective_note", { id, reason: "r", source: seq + 50 });
  assert.match(refused.text, new RegExp(`source: this guild's chat has no message with seq ${seq + 50}`));
  const read = await world.call(place, "objective_get", { id });
  assert.match(read.text, new RegExp(`created by agent ${place.agentName} \\(source: message seq ${seq}\\)`));
  assert.match(read.text, new RegExp(`- entry obrf_\\S+ by agent ${place.agentName} at \\S+, source: message seq ${seq}\\n`));
});

test("the list pages the guild's objectives, the most recently changed first, and filters them", async () => {
  const place = await world.room();
  const ids: string[] = [];
  for (let index = 0; index < 32; index += 1) {
    ids.push(await open(place, { title: `Objective ${index}` }));
  }
  const first = ids[0] ?? "";
  await world.call(place, "objective_update", { id: first, reason: "r", state: "done" });
  await world.call(place, "objective_update", { id: ids[1] ?? "", reason: "r", agent: place.peer.agentName });

  const page = JSON.parse((await world.call(place, "objective_list", {})).text);
  assert.equal(page.objectives.length, 30);
  assert.equal(page.objectives[0].id, ids[1], "the most recently changed comes first");
  assert.deepEqual(Object.keys(page.objectives[0]), ["id", "title", "summary", "state", "waiting_on", "in_charge", "operator", "updated_at"]);
  assert.equal(typeof page.next_before, "string");
  const rest = JSON.parse((await world.call(place, "objective_list", { before: page.next_before })).text);
  assert.equal(rest.objectives.length, 2);
  assert.equal(rest.next_before, null);
  const seen = new Set([...page.objectives, ...rest.objectives].map((objective: { id: string }) => objective.id));
  assert.equal(seen.size, 32);

  const closed = JSON.parse((await world.call(place, "objective_list", { state: "closed" })).text);
  assert.deepEqual(closed.objectives.map((objective: { id: string }) => objective.id), [first]);
  const active = JSON.parse((await world.call(place, "objective_list", { state: "active", before: page.next_before })).text);
  assert.equal(active.objectives.length, 2);
  const open_ = JSON.parse((await world.call(place, "objective_list", { state: "open" })).text);
  assert.equal(open_.objectives.length, 30);
  assert.ok(open_.objectives.every((objective: { state: string }) => objective.state === "open"));
  const theirs = JSON.parse((await world.call(place, "objective_list", { in_charge: place.peer.agentName })).text);
  assert.deepEqual(theirs.objectives.map((objective: { id: string; in_charge: string }) => [objective.id, objective.in_charge]), [[ids[1], place.peer.agentName]]);
  for (const [args, expected] of [
    [{ state: "paused" }, /state must be one of all, active, closed/],
    [{ in_charge: "nobody" }, /in_charge: nobody is not an agent of this guild/],
    [{ before: "garbage" }, /before is not a cursor this box returned/],
  ] as const) {
    assert.match((await world.call(place, "objective_list", args)).text, expected);
  }
});

test("older activity is read by page, with long values clipped", async () => {
  const place = await world.room();
  const id = await open(place);
  await world.call(place, "objective_update", { id, reason: "r", add_links: [{ label: "long", url: `https://example.com/${"p".repeat(250)}` }] });
  for (let index = 0; index < 12; index += 1) {
    await world.call(place, "objective_note", { id, reason: `note ${index}` });
  }
  const read = await world.call(place, "objective_get", { id });
  assert.equal(read.text.match(/^- \S+ note by/gm)?.length, 10);
  const cursor = /older activity: call objective_get with activity_before=(\S+)/.exec(read.text)?.[1];
  assert.ok(cursor, read.text);
  const older = await world.call(place, "objective_get", { id, activity_before: cursor });
  assert.equal(older.text.match(/^- \S+ (note|updated|created) by/gm)?.length, 4);
  assert.doesNotMatch(older.text, /older activity:/);
  const changedLine = /changed: link: \(none\) → (.*)/.exec(older.text)?.[1] ?? "";
  assert.equal(changedLine.length, 201, "a value is shown up to 200 characters, then an ellipsis");
  const bad = await world.call(place, "objective_get", { id, activity_before: "garbage" });
  assert.match(bad.text, /activity_before is not a cursor this box returned/);
});

test("an objective of another guild is not found", async () => {
  const place = await world.room();
  const elsewhere = await world.room();
  const id = await open(elsewhere);
  for (const [name, args] of [
    ["objective_get", {}],
    ["objective_note", { reason: "r" }],
    ["objective_update", { reason: "r", state: "done" }],
    ["objective_brief_write", { reason: "r", action: "add", text: "x" }],
    ["objective_spec_write", { reason: "r", content: "x", expected_version: 1 }],
  ] as const) {
    const answer = await world.call(place, name, { id, ...args });
    assert.equal(answer.text, "ERROR: objective not found");
  }
  assert.deepEqual(await kinds(id), ["created"]);
});

test("an objective tool takes no tool result limit", async () => {
  const listed = await world.app.inject({ method: "GET", url: "/api/orgs/org_home/tool-result-limits", headers: OWNER });
  assert.equal(listed.statusCode, 200, listed.body);
  const fixed: Array<{ catalog_kind: string; catalog_id: string; max_bytes: number }> = listed.json().fixed;
  assert.deepEqual(
    fixed.map((limit) => limit.catalog_id).sort(),
    ["objective_brief_write", "objective_create", "objective_get", "objective_list", "objective_note", "objective_spec_write", "objective_update"],
  );
  assert.ok(fixed.every((limit) => limit.catalog_kind === "native_tool" && limit.max_bytes === 256 * 1024));
  const set = await world.app.inject({
    method: "PUT",
    url: "/api/orgs/org_home/tool-result-limits/native_tool/objective_get",
    headers: { ...OWNER, ...JSON_BODY },
    payload: { max_bytes: 128 * 1024 },
  });
  assert.equal(set.statusCode, 422, set.body);
  assert.match(set.body, /objective_get takes no limit: its results are cut at a fixed 256 KB/);
});

test("the platform seed turns the objective tools on", async () => {
  const bound = await world.db.query<{ catalog_id: string }>(
    `SELECT catalog_id FROM bindings WHERE scope = 'platform' AND catalog_kind = 'native_tool' AND catalog_id LIKE 'objective\\_%' AND enabled ORDER BY catalog_id`,
  );
  assert.deepEqual(
    bound.rows.map((row) => row.catalog_id),
    ["objective_brief_write", "objective_create", "objective_get", "objective_list", "objective_note", "objective_spec_write", "objective_update"],
  );
});
