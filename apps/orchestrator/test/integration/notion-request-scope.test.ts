// How long a Notion permission lasts, on both coaches, through their turns and the public decision
// routes: for the operator's current request, and for the sign-in the login had when it was given.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  insertConversationMessage,
  listConversationMessages,
  nextConversationSeq,
  updateConversationMessage,
} from "../../src/db/conversations.js";
import { connectMcp, deleteMcpConnection, getMcpConnection, type McpConnectionRow } from "../../src/db/mcp.js";
import type { ConversationMessageMetadata } from "../../src/db/schema/index.js";
import { encryptPayload } from "../../src/credentials/crypto.js";
import type { McpPool } from "../../src/mcp/pool.js";
import { HEX_MASTER_KEY } from "../helpers/env.js";
import { TEST_MODEL } from "../helpers/models.js";
import {
  inBox, OPERATOR, overWire, PAGE, READ_TOOL, REQUEST_TOOL, SURFACES, TOKEN, type Box, type Json, type NotionMcp, type Surface,
} from "../helpers/notion-box.js";

const NOTHING_WRITTEN = "Access unavailable. Nothing was written.";
const EXPIRED_CARD = { detail: "access request has expired; ask the coach again" };

const readOf = (box: Box): Json => ({ connection_id: box.orgLogin, tool: "notion-fetch", arguments: { id: PAGE } });
const requestOf = (box: Box): Json => ({ connection_id: box.orgLogin, reason: "Read the plan." });

/** Connects the organisation's Notion login again, on the row it has. */
async function reconnect(box: Box): Promise<void> {
  assert.equal(await box.login(box.notionId, "org", "org_home"), box.orgLogin);
}

/** Makes the organisation's Notion login hold an access token that has expired, in the generation it is in. */
async function expireAccessToken(box: Box): Promise<void> {
  const expired = { access_token: TOKEN, refresh_token: "notion-refresh-token", expires_at: "2026-01-01T00:00:00.000Z" };
  const [ciphertext, nonce] = encryptPayload(expired, Buffer.from(HEX_MASTER_KEY, "hex"));
  await box.db.query("UPDATE mcp_connections SET ciphertext = $2, nonce = $3 WHERE id = $1", [box.orgLogin, ciphertext, nonce]);
}

/** Makes the token endpoint refuse every refresh token. */
function refuseRefreshes(notion: NotionMcp): void {
  notion.refreshStatus = 400;
  notion.refreshError = "invalid_grant";
}

async function storedLogin(box: Box): Promise<McpConnectionRow> {
  const login = await getMcpConnection(box.db, box.orgLogin);
  assert.ok(login);
  return login;
}

/** Connects the organisation's Notion login to the account `hint` names, on the row it has; the row as stored. */
async function reconnectTo(box: Box, hint: string): Promise<McpConnectionRow> {
  const [ciphertext, nonce] = encryptPayload({ access_token: `token of ${hint}` }, Buffer.from(HEX_MASTER_KEY, "hex"));
  const login = {
    connectionId: "conn_unused", bindingId: "bind_unused", serverId: box.notionId, ownerScope: "org" as const, ownerId: "org_home",
    ciphertext, nonce, status: "connected" as const, accountHint: hint,
  };
  await connectMcp(box.db, login, new Date());
  return storedLogin(box);
}

const answerCard = (box: Box, surface: Surface, id: string, seq: number, headers = OPERATOR) =>
  box.send("POST", `/api/${surface}/sessions/${id}/logins/${seq}`, { decision: "grant" }, headers);

/** The metadata of the message at `seq` as the operator app reads it. */
async function shownMetadata(box: Box, surface: Surface, id: string, seq: number): Promise<Json> {
  const rows = (await box.send("GET", `/api/${surface}/sessions/${id}/messages`)).json() as Array<{ seq: number; metadata: Json }>;
  const row = rows.find((message) => message.seq === seq);
  assert.ok(row);
  return row.metadata;
}

/** Where the access card at `seq` stands as the operator app reads it. */
async function shownCard(box: Box, surface: Surface, id: string, seq: number): Promise<unknown> {
  const { notion_access: access } = await shownMetadata(box, surface, id, seq);
  return typeof access === "object" && access !== null && "status" in access ? access.status : "pending";
}

async function assertExpiredUnsent(box: Box, surface: Surface, id: string, seq: number): Promise<void> {
  const decided = await box.decide(surface, id, seq);
  assert.equal(decided.statusCode, 200, decided.body);
  assert.equal(decided.json().state, "expired");
  assert.equal(decided.json().outcome.message, NOTHING_WRITTEN);
}

/** Rewrites the tool result at `seq` with `change`, and the metadata beside it when given. */
async function rewriteResult(
  box: Box,
  key: { surface: Surface; id: string; seq: number },
  change: (content: Json) => Json,
  metadata: ConversationMessageMetadata = {},
): Promise<void> {
  const row = (await listConversationMessages(box.db, key.surface, key.id)).find((message) => message.seq === key.seq);
  assert.ok(row?.payload.role === "tool");
  await updateConversationMessage(box.db, key.surface, {
    session_id: key.id,
    seq: key.seq,
    payload: { ...row.payload, content: JSON.stringify(change(JSON.parse(row.payload.content) as Json)) },
    metadata: { ...row.metadata, ...metadata },
  });
}

const BOUND_KEYS = ["request_seq", "org_id", "login_generation", "grant_seq"];

/** A card as a release that bound none of them wrote it. */
function unbound(content: Json, version: number | undefined): Json {
  const kept = Object.entries(content).filter(([key]) => key !== "version" && !BOUND_KEYS.includes(key));
  return { ...Object.fromEntries(kept), ...(version === undefined ? {} : { version }) };
}

for (const surface of SURFACES) {
  test(`${surface}: a read grant lasts for the turns of its own request`, { timeout: 90_000 }, () =>
    inBox(async (box) => {
      const id = await box.newSession(surface);
      const granted = await box.grant(surface, id);
      const read = await box.coach(surface, id, READ_TOOL[surface], readOf(box));
      assert.match(String(read.body.content), /source="connection_tool"/);
      assert.equal(box.calls.length, 1);

      const refused = await box.ask(surface, id, READ_TOOL[surface], readOf(box));
      assert.equal(refused.body.error, "access_required");
      assert.equal(box.calls.length, 1);
      const card = await box.ask(surface, id, REQUEST_TOOL[surface], requestOf(box));
      assert.equal(card.body.widget, `${surface}_connection_access`);
      assert.notEqual(card.seq, granted);
      assert.equal(await shownCard(box, surface, id, card.seq), "pending");
    }));

  test(`${surface}: a message that follows no decision is a new request, whatever it says it is`, { timeout: 90_000 }, () =>
    inBox(async (box) => {
      const id = await box.newSession(surface);
      await box.grant(surface, id);
      await box.coach(surface, id, READ_TOOL[surface], readOf(box));
      assert.equal((await box.coach(surface, id, READ_TOOL[surface], readOf(box))).body.error, "access_required");
      assert.equal(box.calls.length, 1);
    }));

  test(`${surface}: the operator's next message expires the cards that wait`, { timeout: 90_000 }, () =>
    inBox(async (box) => {
      const write = await box.waiting(surface);
      await box.ask(surface, write.id, READ_TOOL[surface], readOf(box));
      await assertExpiredUnsent(box, surface, write.id, write.seq);

      const id = await box.newSession(surface);
      const card = await box.ask(surface, id, REQUEST_TOOL[surface], requestOf(box));
      await box.ask(surface, id, READ_TOOL[surface], readOf(box));
      assert.equal(await shownCard(box, surface, id, card.seq), "expired");
      const answered = await answerCard(box, surface, id, card.seq);
      assert.equal(answered.statusCode, 409, answered.body);
      assert.deepEqual(answered.json(), EXPIRED_CARD);
      assert.equal(box.calls.length, 0);
    }));

  test(`${surface}: connecting the login again expires what was allowed on it before`, { timeout: 90_000 }, () =>
    inBox(async (box) => {
      const { id, seq } = await box.waiting(surface);
      await reconnect(box);
      await assertExpiredUnsent(box, surface, id, seq);
      assert.equal((await box.coach(surface, id, READ_TOOL[surface], readOf(box))).body.error, "access_required");

      const card = await box.ask(surface, id, REQUEST_TOOL[surface], requestOf(box));
      await reconnect(box);
      assert.equal(await shownCard(box, surface, id, card.seq), "expired");
      assert.deepEqual((await answerCard(box, surface, id, card.seq)).json(), EXPIRED_CARD);
      assert.equal(box.calls.length, 0);
    }));

  test(`${surface}: a login connected again after the write's checks takes no write`, { timeout: 90_000 }, () =>
    overWire(async (box, notion, pool) => {
      const { id, seq } = await box.waiting(surface);
      const callOnce = pool.callOnce.bind(pool);
      pool.callOnce = async (...sent: Parameters<McpPool["callOnce"]>) => {
        await reconnect(box);
        return callOnce(...sent);
      };
      notion.requests.length = 0;
      const { state, outcome } = (await box.decide(surface, id, seq)).json();
      assert.equal(state, "failed");
      assert.equal(outcome.message, "The write was not sent to Notion.");
      assert.deepEqual(notion.requests, []);
      assert.equal((await box.decide(surface, id, seq)).statusCode, 409);
      assert.deepEqual(notion.requests, []);
    }));

  test(`${surface}: a login connected again after the read's checks is not read`, { timeout: 90_000 }, () =>
    overWire(async (box, notion, pool) => {
      const id = await box.newSession(surface);
      await box.grant(surface, id);
      const { getMcpConnection } = pool.database;
      pool.database.getMcpConnection = async (connectionId) => {
        pool.database.getMcpConnection = getMcpConnection;
        await reconnect(box);
        return getMcpConnection(connectionId);
      };
      notion.requests.length = 0;
      const { body } = await box.coach(surface, id, READ_TOOL[surface], readOf(box));
      assert.match(String(body.error), /reconnected/);
      assert.deepEqual(notion.requests, []);
    }));

  test(`${surface}: authority a session held before requests were bound allows nothing on Notion`, { timeout: 90_000 }, () =>
    inBox(async (box) => {
      const id = await box.newSession(surface);
      const card = await box.ask(surface, id, REQUEST_TOOL[surface], requestOf(box));
      await rewriteResult(box, { surface, id, seq: card.seq }, (content) => unbound(content, undefined));
      assert.equal(await shownCard(box, surface, id, card.seq), "expired");
      assert.deepEqual((await answerCard(box, surface, id, card.seq)).json(), EXPIRED_CARD);

      await rewriteResult(box, { surface, id, seq: card.seq }, (content) => content, {
        access_status: "granted",
        access_resolved_at: new Date().toISOString(),
        resolved_by_user_id: "user_operator",
      });
      if (surface === "studio") {
        await box.db.query("UPDATE studio_sessions SET granted_connection_ids = $2::jsonb WHERE id = $1", [id, JSON.stringify([box.orgLogin])]);
      }
      assert.equal((await box.coach(surface, id, READ_TOOL[surface], readOf(box))).body.error, "access_required");
      assert.equal((await box.propose(surface, id)).body.error, "access_required");

      const { id: writing, seq } = await box.waiting(surface);
      await rewriteResult(box, { surface, id: writing, seq }, (content) => unbound(content, 1));
      await assertExpiredUnsent(box, surface, writing, seq);
      assert.equal(box.calls.length, 0);
    }));

  test(`${surface}: a grant survives the token refresh of its login`, { timeout: 90_000 }, () =>
    overWire(async (box, notion) => {
      const id = await box.newSession(surface);
      await box.grant(surface, id);
      const { seq } = await box.propose(surface, id);
      await expireAccessToken(box);
      notion.revokeToken();
      assert.equal((await box.decide(surface, id, seq)).json().state, "succeeded");
      assert.equal(notion.refreshes, 1);
      const read = await box.coach(surface, id, READ_TOOL[surface], readOf(box));
      assert.match(String(read.body.content), /The plan\./);
      assert.equal(notion.calls(), 2);
    }));

  test(`${surface}: a refresh refused after its login was connected again leaves the new sign-in as it is`, { timeout: 90_000 }, () =>
    overWire(async (box, notion) => {
      const { id, seq } = await box.waiting(surface);
      await expireAccessToken(box);
      refuseRefreshes(notion);
      const before = await storedLogin(box);
      const reconnected: McpConnectionRow[] = [];
      notion.duringRefresh = async () => {
        reconnected.push(await reconnectTo(box, "Beta"));
      };
      const decided = await box.decide(surface, id, seq);
      assert.equal(notion.refreshes, 1);
      const [beta] = reconnected;
      assert.ok(beta);
      assert.notEqual(beta.login_generation, before.login_generation);
      assert.equal(beta.status, "connected");
      const stored = await storedLogin(box);
      assert.equal(stored.account_hint, "Beta");
      assert.deepEqual(stored, beta);
      assert.equal(decided.json().state, "failed", decided.body);
      assert.match(decided.json().outcome.evidence, /connection was reconnected after this call was allowed/);
      assert.equal(notion.calls(), 0);
    }));

  test(`${surface}: a refused refresh disconnects the login it was for`, { timeout: 90_000 }, () =>
    overWire(async (box, notion) => {
      const { id, seq } = await box.waiting(surface);
      await expireAccessToken(box);
      refuseRefreshes(notion);
      const before = await storedLogin(box);
      const decided = await box.decide(surface, id, seq);
      assert.equal(decided.json().state, "failed", decided.body);
      const after = await storedLogin(box);
      assert.equal(after.status, "disconnected");
      assert.deepEqual(after.ciphertext, before.ciphertext);
      assert.equal(after.account_hint, before.account_hint);
      assert.equal(after.login_generation, before.login_generation);
      assert.equal(notion.refreshes, 1);
      assert.equal(notion.calls(), 0);
    }));

  test(`${surface}: a refresh refused after its login was deleted fails the write as disconnected`, { timeout: 90_000 }, () =>
    overWire(async (box, notion) => {
      const { id, seq } = await box.waiting(surface);
      await expireAccessToken(box);
      refuseRefreshes(notion);
      notion.duringRefresh = async () => {
        await deleteMcpConnection(box.db, box.orgLogin);
      };
      const decided = await box.decide(surface, id, seq);
      assert.equal(decided.json().state, "failed", decided.body);
      assert.match(decided.json().outcome.evidence, /connection is disconnected/);
      assert.equal(notion.calls(), 0);
    }));

  test(`${surface}: a write waiting across a restart is allowed once`, { timeout: 90_000 }, () =>
    inBox(async (box) => {
      const { id, seq } = await box.waiting(surface);
      await box.restart();
      assert.equal((await box.shown(surface, id, seq)).state, "pending");
      assert.equal((await box.decide(surface, id, seq)).json().state, "succeeded");
      assert.equal((await box.decide(surface, id, seq)).statusCode, 409);
      assert.equal(box.calls.length, 1);
      const read = await box.coach(surface, id, READ_TOOL[surface], readOf(box));
      assert.match(String(read.body.content), /source="connection_tool"/);
    }));

  test(`${surface}: an operator of another organisation can neither answer a card nor read through its grant`, { timeout: 90_000 }, () =>
    inBox(async (box) => {
      const owned = await box.db.query<{ org_id: string }>("SELECT org_id FROM org_members WHERE user_id = 'user_outsider'");
      const outsider = { "X-Guilds-User": "user_outsider", "X-Guilds-Org": String(owned.rows[0]?.org_id) };
      const id = await box.newSession(surface);
      const card = await box.ask(surface, id, REQUEST_TOOL[surface], requestOf(box));
      assert.equal((await answerCard(box, surface, id, card.seq, outsider)).statusCode, 404);
      assert.equal(await shownCard(box, surface, id, card.seq), "pending");
      assert.equal((await answerCard(box, surface, id, card.seq)).statusCode, 200);

      const { seq } = await box.propose(surface, id);
      assert.equal((await box.decide(surface, id, seq, "allow_once", outsider)).statusCode, 404);
      const message = await box.send("POST", `/api/${surface}/sessions/${id}/messages`, { content: "go on", continuation: true }, outsider);
      assert.equal(message.statusCode, 404);
      assert.equal((await box.shown(surface, id, seq)).state, "pending");
      assert.equal(box.calls.length, 0);
    }));

  test(`${surface}: a grant counts only in the session it was given in`, { timeout: 90_000 }, () =>
    inBox(async (box) => {
      const id = await box.newSession(surface);
      const granted = await box.grant(surface, id);
      const row = (await listConversationMessages(box.db, surface, id)).find((message) => message.seq === granted);
      assert.ok(row);
      const sibling = await box.newSession(surface);
      await box.ask(surface, sibling, READ_TOOL[surface], readOf(box));
      await insertConversationMessage(
        box.db,
        surface,
        { ...row, session_id: sibling, seq: await nextConversationSeq(box.db, surface, sibling) },
        new Date(),
      );
      assert.equal((await box.coach(surface, sibling, READ_TOOL[surface], readOf(box))).body.error, "access_required");
      assert.equal(box.calls.length, 0);
    }));
}

test("a turn that follows a decided Task draft goes on with the request, and one that follows an open draft does not", { timeout: 90_000 }, () =>
  inBox(async (box) => {
    await box.ok("POST", `/api/guilds/${box.guildId}/agents`, { name: "writer", config: { model: TEST_MODEL, browser: false } });
    const id = await box.newSession("studio");
    await box.grant("studio", id);
    for (const decision of ["publish", "discard"]) {
      const draft = await box.coach("studio", id, "studio_create_task_draft", {
        agent_id: "writer",
        proposed_content: `Write the plan, then ${decision} it.\n`,
        rationale: "The Task has no plan.",
      });
      assert.equal(draft.body.widget, "studio_task_draft", JSON.stringify(draft.body));
      await box.ok("POST", `/api/studio/drafts/${String(draft.body.draft_id)}/${decision}`);
      const read = await box.coach("studio", id, READ_TOOL.studio, readOf(box));
      assert.match(String(read.body.content), /source="connection_tool"/);
      await box.grant("studio", id);
    }
    await box.coach("studio", id, "studio_create_task_draft", {
      agent_id: "writer",
      proposed_content: "Write nothing.\n",
      rationale: "The plan is done.",
    });
    assert.equal((await box.coach("studio", id, READ_TOOL.studio, readOf(box))).body.error, "access_required");
    assert.equal(box.calls.length, 2);
  }));

test("a login taken back expires the writes proposed under it, and granting it again does not bring them back", { timeout: 90_000 }, () =>
  inBox(async (box) => {
    const { id, seq } = await box.waiting("studio");
    const permission = `/api/studio/sessions/${id}/connections/${box.orgLogin}`;
    await box.ok("PUT", permission, { granted: false });
    const card = await box.coach("studio", id, REQUEST_TOOL.studio, requestOf(box));
    assert.equal(card.body.widget, "studio_connection_access");
    await box.ok("PUT", permission, { granted: true });
    assert.equal(await shownCard(box, "studio", id, card.seq), "granted");
    assert.equal((await box.shown("studio", id, seq)).state, "expired");
    assert.equal((await box.decide("studio", id, seq)).statusCode, 409);
    assert.equal(box.calls.length, 0);
  }));

test("a Notion login is granted from Studio's logins only while the coach's request waits, and never to the session", { timeout: 90_000 }, () =>
  inBox(async (box) => {
    const id = await box.newSession("studio");
    const permission = `/api/studio/sessions/${id}/connections/${box.orgLogin}`;
    const listed = async () => {
      const { connections } = await box.ok("GET", `/api/studio/sessions/${id}/connections`);
      const [login] = connections as Json[];
      return { granted: login?.granted, grantable: login?.grantable, grant_lasts: login?.grant_lasts };
    };
    assert.deepEqual(await listed(), { granted: false, grantable: false, grant_lasts: "request" });
    assert.equal((await box.send("PUT", permission, { granted: true })).statusCode, 409);

    await box.ask("studio", id, REQUEST_TOOL.studio, requestOf(box));
    assert.deepEqual(await listed(), { granted: false, grantable: true, grant_lasts: "request" });
    const granted = await box.ok("PUT", permission, { granted: true });
    assert.deepEqual(granted.granted_connection_ids, []);
    assert.equal((await listed()).granted, true);
    await box.ask("studio", id, READ_TOOL.studio, readOf(box));
    assert.equal((await listed()).granted, false);
  }));
