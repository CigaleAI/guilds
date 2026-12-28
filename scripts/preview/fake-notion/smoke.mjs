// The walk of docs/contributing/preview-fake-notion.md over HTTP, as the operator, on a box seed.ts
// seeded. It prints one line per step and fails on the first that differs (smoke.sh runs it).
//
//   node smoke.mjs <orchestrator base URL> <call log base URL>

import assert from "node:assert/strict";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import {
  COACH_MODEL,
  FAKE_NOTION_HOST,
  FAKE_NOTION_PORT,
  NOTES_PAGE_ID,
  NOTION_CONNECTION_ID,
  OTHER_PARENT_PAGE_ID,
  OTHER_WORKSPACE_ID,
  PARENT_PAGE_ID,
  SPOOF_CONNECTION_ID,
  WORKSPACE_ID,
} from "./fixture.mjs";

const [base, log] = process.argv.slice(2);
const model = `local/${COACH_MODEL}`;
const UNKNOWN_PAGE_ID = "7e570000-0000-4000-8000-00000000dead";

async function send(method, url, body) {
  const response = await fetch(url, {
    method,
    ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const answer = await response.text();
  assert.ok(response.ok, `${method} ${url}: ${response.status} ${answer}`);
  return JSON.parse(answer);
}

function step(label, seen) {
  console.log(`ok  ${label}: ${seen}`);
}

/** Runs `act` on an empty call log and returns the calls it made. */
async function callsOf(act) {
  await send("POST", `${log}/calls/reset`);
  await act();
  return send("GET", `${log}/calls`);
}

/** Opens a session with the scripted coach on `surface`. */
async function openSession(surface, guildId) {
  const body =
    surface === "studio"
      ? { mode: "optimize", source_guild_id: guildId, coach_config: { model, temperature: 0.2 } }
      : { model };
  const { id } = await send("POST", `${base}/api/${surface}/sessions`, body);
  const url = `${base}/api/${surface}/sessions/${id}`;

  /** Sends `message`, waits for the turn to end, and returns its tool result and its reply. */
  async function take(message) {
    const before = (await send("GET", `${url}/messages`)).length;
    await send("POST", `${url}/messages`, message);
    while ((await send("GET", url)).generation_state !== "idle") {
      await sleep(100);
    }
    const turn = (await send("GET", `${url}/messages`)).slice(before);
    const result = turn.find((message) => message.payload.role === "tool");
    const reply = turn.findLast((message) => message.payload.role === "assistant");
    return {
      seq: result?.seq,
      result: result && JSON.parse(result.payload.content),
      reply: reply?.payload.content,
    };
  }

  /** Asks for `content` as a new request. */
  const say = (content) => take({ content });

  /** Has the coach ask to read through a login first, and grants it. */
  async function grant(directive = "fake: request") {
    const { seq, result } = await say(directive);
    assert.equal(result.widget, `${surface}_connection_access`, JSON.stringify(result));
    await send("POST", `${url}/logins/${seq}`, { decision: "grant" });
  }

  /** Runs `directive` in a request of its own that is granted the read first. */
  async function sayGranted(directive) {
    await grant(`fake: request\n${directive}`);
    return take({ content: "Granted. Continue.", continuation: true });
  }

  /** Has the coach propose the write `directive` names, and returns the seq it waits at. */
  async function propose(directive) {
    const { seq, result } = await sayGranted(directive);
    assert.equal(result.state, "pending", JSON.stringify(result));
    return seq;
  }

  /** Decides the write proposed at `seq`, and returns the settled proposal. */
  function settle(seq, decision) {
    return send("POST", `${url}/notion-writes/${seq}`, { decision });
  }

  /** Has the coach propose the write `directive` names, decides it, and returns the settled proposal. */
  async function decide(directive, decision) {
    return settle(await propose(directive), decision);
  }

  return { url, say, grant, sayGranted, propose, settle, decide };
}

/** Reads, creates once and appends once on `surface`, each write sent exactly once. */
async function walkWrites(surface, session) {
  const denied = await session.say(`fake: fetch ${PARENT_PAGE_ID}`);
  assert.equal(denied.result.error, "access_required");
  const read = await session.sayGranted(`fake: fetch ${PARENT_PAGE_ID}`);
  assert.match(read.result.content, /test-preview-parent/);
  step(`${surface} reads after the grant`, read.reply.replaceAll("\n", " ").slice(0, 160));
  const next = await session.say(`fake: fetch ${PARENT_PAGE_ID}`);
  assert.equal(next.result.error, "access_required");
  step(`${surface} reads in the next request`, next.result.error);

  const calls = await callsOf(async () => {
    const created = await session.decide(
      `fake: create ${PARENT_PAGE_ID} test-${surface}-page | # Created\n\nBy the ${surface} coach.`,
      "allow_once",
    );
    assert.equal(created.state, "succeeded", JSON.stringify(created));
    const page = created.outcome.page_id;
    step(`${surface} create, allowed once`, `${created.state}, ${created.outcome.page_url}`);
    const appended = await session.decide(`fake: append ${page} | Appended.`, "allow_once");
    assert.equal(appended.state, "succeeded", JSON.stringify(appended));
    step(`${surface} append, allowed once`, appended.state);
  });
  assert.deepEqual(calls.by_tool, { "notion-create-pages": 1, "notion-update-page": 1 });
  assert.equal(calls.total, 2);
  assert.deepEqual(calls.calls.map((call) => call.workspace), [WORKSPACE_ID, WORKSPACE_ID]);
  step(`${surface} call log`, JSON.stringify(calls.by_tool));
}

/** Allows `directive`, whose answer is lost, and checks that the write arrived once. */
async function loseAnswer(session, directive, outcome) {
  const started = Date.now();
  let settled;
  const calls = await callsOf(async () => {
    settled = await session.decide(directive, "allow_once");
  });
  assert.equal(settled.state, "uncertain", JSON.stringify(settled));
  assert.deepEqual(calls.calls.map((call) => call.outcome), [outcome]);
  const seconds = Math.round((Date.now() - started) / 1000);
  step(`answer ${outcome}`, `${settled.state} after ${seconds}s, ${calls.total} call recorded`);
}

/** Writes a one-agent recipe into a Builder session and applies it as the guild `name`, whose id it returns. */
async function applyRecipe({ url }, name) {
  const { recipe } = await send("GET", url);
  const { body, body_version } = recipe;
  body.meta.name = name;
  body.guild.name_suggestion = name;
  body.roles = [{ role: "test-smoke-writer", config: { model }, task: { body: "Wait for a message." } }];
  await send("PUT", `${url}/recipe`, { expected_body_version: body_version, recipe: body });
  const { errors } = await send("POST", `${url}/validate`);
  assert.deepEqual(errors, []);
  await send("POST", `${url}/publish`);
  const applied = await send("POST", `${url}/deploy`, { guild_name: name });
  return applied.guild_id;
}

/** The status the proxy answers a CONNECT to `target` with. */
function connectStatus(target) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port: 3128, method: "CONNECT", path: target });
    request.on("connect", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    request.on("error", reject).end();
  });
}

/** A write each of `sessions` waits on the operator with: a page `title` under `parentId`. */
async function stageWrites(sessions, parentId, title) {
  const staged = [];
  for (const [surface, session] of Object.entries(sessions)) {
    const seq = await session.propose(`fake: create ${parentId} test-${surface}-${title} | No.`);
    staged.push({ surface, session, seq });
  }
  return staged;
}

/** Allows each of the `staged` writes, and checks that it expired and that no call arrived. */
async function expectExpired(staged, when) {
  const lapsed = await callsOf(async () => {
    for (const { surface, session, seq } of staged) {
      const { state, outcome } = await session.settle(seq, "allow_once");
      assert.equal(state, "expired");
      assert.equal(outcome.message, "Access unavailable. Nothing was written.");
      step(`${surface} create, allowed after the ${when}`, `${state}, ${outcome.message}`);
    }
  });
  assert.equal(lapsed.total, 0);
  step(`call log after the ${when}`, `${lapsed.total} calls`);
}

/** The Notion login as the operator app reads it. */
const readLogin = () => send("GET", `${base}/api/mcp/connections/${NOTION_CONNECTION_ID}`);

/** Has the fake take back the tokens of `workspace`, and a test call on the login find out. */
async function signOut(workspace) {
  const signedOut = await fetch(`${log}/sign-out`, { method: "POST", body: new URLSearchParams({ workspace }) });
  assert.equal(signedOut.status, 200);
  const tested = await fetch(`${base}/api/mcp/connections/${NOTION_CONNECTION_ID}/call`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool: "notion-search", arguments: { query: "test" } }),
  });
  assert.equal(tested.status, 409, await tested.text());
  assert.equal((await readLogin()).status, "disconnected");
  step(`sign-out of ${workspace}`, "the login is disconnected");
}

/** Connects the login to `workspace` from the Builder's connect card, through the fake's sign-in page. */
async function reconnect(orgId, workspace) {
  const connecting = await openSession("builder");
  const { result } = await connecting.say("fake: connect");
  assert.equal(result.connect_now, true, JSON.stringify(result));
  const started = await send("POST", `${base}/api/mcp/connections`, {
    mcp_server_id: result.server.id,
    owner_scope: "org",
    owner_id: orgId,
  });
  assert.equal(started.id, NOTION_CONNECTION_ID);
  const page = await (await fetch(started.authorization_url)).text();
  const links = [...page.matchAll(/href="([^"]+)"/g)].map(([, href]) => new URL(href, started.authorization_url));
  const picked = links.find((link) => link.searchParams.get("workspace") === workspace);
  const returned = await fetch(picked);
  assert.equal(returned.status, 200, await returned.text());
  assert.ok(returned.url.startsWith(`${base}/api/mcp/oauth/callback`), returned.url);
  const login = await readLogin();
  assert.equal(login.status, "connected");
  assert.equal(login.account_hint, workspace);
  step("reconnected through the connect card", `${login.id}, ${login.account_hint}`);
}

for (const [target, status] of [
  [`${FAKE_NOTION_HOST}:80`, 200],
  ["127.0.0.1:5432", 403],
  ["localhost:5432", 403],
  ["mcp.notion.com:443", 403],
]) {
  assert.equal(await connectStatus(target), status, target);
  step(`proxy CONNECT ${target}`, status);
}

const direct = await fetch(`http://127.0.0.1:${FAKE_NOTION_PORT}/.well-known/oauth-protected-resource/mcp`);
assert.equal(direct.status, 200);
step("the authorization server without the proxy", direct.status);

const guild = await send("POST", `${base}/api/guilds`, { name: "preview" });
const studio = await openSession("studio", guild.id);
await walkWrites("studio", studio);

const mutating = await callsOf(async () => {
  const { result } = await studio.sayGranted("fake: write-tool");
  assert.match(result.error, /not read-only/);
  step("write tool through the read grant", result.error);
});
assert.equal(mutating.total, 0);

const declined = await callsOf(async () => {
  const { state } = await studio.decide(`fake: append ${NOTES_PAGE_ID} | No.`, "decline");
  assert.equal(state, "declined");
});
assert.equal(declined.total, 0);
step("declined write", `declined, ${declined.total} calls`);

const refused = await studio.decide(`fake: append ${UNKNOWN_PAGE_ID} | No page.`, "allow_once");
assert.equal(refused.state, "failed", JSON.stringify(refused));
step("append to an unknown page", refused.state);

const spoofed = await callsOf(async () => {
  await studio.grant(`fake[${SPOOF_CONNECTION_ID}]: request`);
  const { result } = await studio.say(
    `fake[${SPOOF_CONNECTION_ID}]: create ${PARENT_PAGE_ID} test-spoof | No.`,
  );
  assert.match(result.error, /platform's Notion connector/);
  step("write to the server named Notion", result.error);
});
assert.equal(spoofed.total, 0);
const spoofRead = await studio.say(`fake[${SPOOF_CONNECTION_ID}]: fetch ${NOTES_PAGE_ID}`);
assert.match(spoofRead.result.content, /test-preview-notes/);
step("read from the server named Notion", "answered");

await loseAnswer(studio, `fake: append ${NOTES_PAGE_ID} | test-drop`, "dropped");
await loseAnswer(studio, `fake: create ${PARENT_PAGE_ID} test-timeout | Held.`, "held");

const builder = await openSession("builder");
const hidden = await builder.say(`fake[${SPOOF_CONNECTION_ID}]: request`);
assert.match(hidden.result.error, /not available/);
step("builder asks for the server named Notion", hidden.result.error);
await walkWrites("builder", builder);

const fresh = await openSession("studio", guild.id);
const ungranted = await fresh.say(`fake: fetch ${PARENT_PAGE_ID}`);
assert.equal(ungranted.result.error, "access_required");
step("the Builder grant in a new Studio session", ungranted.result.error);
const help = await fresh.say("hello");
assert.match(help.reply, /fake: request/);
step("any other message", "the directives are listed");

const designer = await openSession("builder");
await designer.grant();
let appliedId;
const applying = await callsOf(async () => {
  appliedId = await applyRecipe(designer, "test-smoke-applied");
});
assert.equal(applying.total, 0);
step("Builder apply", `guild ${appliedId}, ${applying.total} calls`);
const access = await send("GET", `${base}/api/guilds/${appliedId}/access`);
const inherited = access.mcp.find((server) => server.connection_id === NOTION_CONNECTION_ID);
assert.equal(inherited?.enabled, true, JSON.stringify(inherited));
assert.equal(inherited.source_scope, "org");
step("the applied guild's Notion login", `active via ${inherited.source_scope}`);
const appliedStudio = await openSession("studio", appliedId);
const unread = await appliedStudio.say(`fake: fetch ${PARENT_PAGE_ID}`);
assert.equal(unread.result.error, "access_required");
step("the Builder grant in the applied guild's Studio", unread.result.error);

const [org] = await send("GET", `${base}/api/orgs`);
const beforeReconnect = await stageWrites({ studio, builder }, PARENT_PAGE_ID, "reconnected");
await signOut(WORKSPACE_ID);
await reconnect(org.id, OTHER_WORKSPACE_ID);
const untouched = await send("GET", `${log}/workspaces`);
await expectExpired(beforeReconnect, "reconnect");
assert.deepEqual(await send("GET", `${log}/workspaces`), untouched);
step("workspaces after the reconnect", "unchanged");
for (const [surface, session] of Object.entries({ studio, builder })) {
  const read = await session.sayGranted(`fake: fetch ${OTHER_PARENT_PAGE_ID}`);
  assert.match(read.result.content, /test-preview-parent-b/);
  step(`${surface} reads after a new grant`, OTHER_WORKSPACE_ID);
}

// Last: nothing brings the login back.
const beforeDisconnect = await stageWrites({ studio, builder }, OTHER_PARENT_PAGE_ID, "disconnected");
const disconnected = await fetch(`${base}/api/mcp/connections/${NOTION_CONNECTION_ID}`, { method: "DELETE" });
assert.equal(disconnected.status, 204);
await expectExpired(beforeDisconnect, "disconnect");
