// The Notion reads and writes the Studio and Builder coaches ask for, through the coach's own turn
// and the public decision routes, against a fake MCP that records every call, or through the real pool
// against an MCP server that records every request.

import assert from "node:assert/strict";
import { test } from "node:test";
import { encryptPayload } from "../../src/credentials/crypto.js";
import { insertConversationMessage, listConversationMessages, nextConversationSeq } from "../../src/db/conversations.js";
import { deleteMcpConnection } from "../../src/db/mcp.js";
import { McpError, McpRpcError } from "../../src/mcp/errors.js";
import type { McpPool } from "../../src/mcp/pool.js";
import type { NotionWriteProposal } from "../../src/notion-writes/proposal.js";
import { logWriter } from "../../src/observability/log.js";
import { sentryCapture } from "../../src/observability/sentry.js";
import { HEX_MASTER_KEY } from "../helpers/env.js";
import { TEST_MODEL } from "../helpers/models.js";
import { resultReply, rpcErrorReply, type CallReply, type RpcRequest } from "../helpers/notion-mcp.js";
import {
  CREATED, inBox, OPERATOR, OUTSIDER, overWire, PAGE, pageReply, PROPOSE_TOOL, READ_TOOL, REQUEST_TOOL, SURFACES,
  TEAMMATE, TOKEN, UNAVAILABLE, type Box, type Json, type NotionMcp, type Surface,
} from "../helpers/notion-box.js";
for (const surface of SURFACES) {
  test(`${surface}: a granted login is read, then each allowed write is sent once`, { timeout: 90_000 }, () =>
    inBox(async ({ calls, orgLogin, newSession, coach, ask, grant, propose, proposeAnew, decide, shown }) => {
      const id = await newSession(surface);
      const read = { connection_id: orgLogin, tool: "notion-fetch", arguments: { id: PAGE } };
      assert.equal((await ask(surface, id, READ_TOOL[surface], read)).body.error, "access_required");
      assert.equal((await proposeAnew(surface, id)).body.error, "access_required");
      assert.equal(calls.length, 0);

      await grant(surface, id);
      const evidence = await coach(surface, id, READ_TOOL[surface], read);
      assert.match(String(evidence.body.content), /source="connection_tool"/);
      calls.length = 0;
      await grant(surface, id);

      const create = await propose(surface, id);
      assert.equal(create.body.surface, surface);
      assert.equal(create.body.session_id, id);
      assert.equal(calls.length, 0);
      const created = await decide(surface, id, create.seq);
      assert.equal(created.statusCode, 200, created.body);
      assert.deepEqual(calls, [
        {
          connection: orgLogin,
          tool: "notion-create-pages",
          arguments: { parent: { page_id: PAGE }, pages: [{ properties: { title: "Launch plan" }, content: "# Plan" }] },
        },
      ]);
      const kept = await shown(surface, id, create.seq);
      assert.deepEqual(kept, created.json());
      assert.equal(kept.state, "succeeded");
      assert.equal(kept.decided_by_user_id, "user_operator");
      assert.equal(kept.outcome?.page_id, CREATED);
      assert.doesNotMatch(created.body, new RegExp(TOKEN));

      const append = await propose(surface, id, { operation: "append", title: undefined, content: "One more line" });
      assert.equal((await decide(surface, id, append.seq)).json().state, "succeeded");
      assert.deepEqual(calls.slice(1), [
        {
          connection: orgLogin,
          tool: "notion-update-page",
          arguments: { page_id: PAGE, command: "insert_content", content: "One more line", position: { type: "end" } },
        },
      ]);
    }));

  test(`${surface}: a declined write is never sent and stays declined`, { timeout: 90_000 }, () =>
    inBox(async ({ calls, waiting, decide, shown }) => {
      const { id, seq } = await waiting(surface);
      assert.equal((await decide(surface, id, seq, "decline")).json().state, "declined");
      assert.equal((await shown(surface, id, seq)).state, "declined");
      const reversed = await decide(surface, id, seq);
      assert.equal(reversed.statusCode, 409);
      assert.deepEqual(reversed.json(), { detail: "notion write is already declined" });
      assert.equal(calls.length, 0);
    }));

  test(`${surface}: one approval sends once, replayed or raced`, { timeout: 90_000 }, () =>
    inBox(async ({ calls, waiting, decide }) => {
      const first = await waiting(surface);
      const raced = await Promise.all([decide(surface, first.id, first.seq), decide(surface, first.id, first.seq)]);
      assert.deepEqual(raced.map((response) => response.statusCode).sort(), [200, 409]);
      assert.equal(calls.length, 1);
      assert.equal((await decide(surface, first.id, first.seq)).statusCode, 409);
      assert.equal(calls.length, 1);
    }));

  test(`${surface}: a lost answer is uncertain, a refusal failed, and neither is sent again`, { timeout: 90_000 }, () =>
    inBox(async ({ calls, provider, waiting, propose, decide, shown }) => {
      const { id, seq } = await waiting(surface);
      provider.answer = async () => {
        throw new McpError("mcp request timed out");
      };
      const lost = await decide(surface, id, seq);
      assert.equal(lost.json().state, "uncertain");
      assert.match(lost.json().outcome.message, /check Notion before proposing it again/);
      assert.equal((await shown(surface, id, seq)).state, "uncertain");
      assert.equal((await decide(surface, id, seq)).statusCode, 409);
      assert.equal(calls.length, 1);

      const next = await propose(surface, id);
      provider.answer = async () => {
        throw new McpRpcError(-32602, `invalid parent for ${TOKEN}`);
      };
      const refused = await decide(surface, id, next.seq);
      assert.equal(refused.json().state, "failed");
      assert.doesNotMatch(refused.body, new RegExp(TOKEN));
      assert.equal(calls.length, 2);
    }));

  test(`${surface}: a write whose login was disconnected is never sent`, { timeout: 90_000 }, () =>
    inBox(async ({ db, calls, orgLogin, newSession, grant, proposeEach, decide, shown }) => {
      const id = await newSession(surface);
      await grant(surface, id);
      const [first, second] = await proposeEach(surface, id, [{}, {}]);
      assert.ok(first && second);
      await db.query("UPDATE mcp_connections SET status = 'disconnected' WHERE id = $1", [orgLogin]);
      const allowed = await decide(surface, id, first.seq);
      assert.equal(allowed.json().state, "expired");
      assert.match(allowed.json().outcome.message, /Access unavailable/);
      assert.equal((await shown(surface, id, second.seq)).state, "expired");
      assert.equal((await decide(surface, id, second.seq)).statusCode, 409);
      assert.equal(calls.length, 0);
    }));

  test(`${surface}: only the session's own operator decides its writes`, { timeout: 90_000 }, () =>
    inBox(async ({ calls, waiting, decide, shown }) => {
      const { id, seq } = await waiting(surface);
      for (const headers of [TEAMMATE, OUTSIDER, { ...OUTSIDER, "X-Guilds-Org": "org_missing" }]) {
        for (const decision of ["allow_once", "decline"]) {
          const refused = await decide(surface, id, seq, decision, headers);
          assert.ok([403, 404].includes(refused.statusCode), `${refused.statusCode} ${refused.body}`);
        }
      }
      assert.equal((await shown(surface, id, seq)).state, "pending");
      assert.equal(calls.length, 0);
    }));

  test(`${surface}: a decision carries no payload, and only the two operations can be proposed`, { timeout: 90_000 }, () =>
    inBox(async ({ calls, send, newSession, grant, propose, proposeEach, coach, orgLogin }) => {
      const id = await newSession(surface);
      await grant(surface, id);
      const refusals = await proposeEach(surface, id, [
        { operation: "delete_page" },
        { operation: "replace_content" },
        { target_id: "not-a-page" },
        { content: "a\u202eb" },
        { content: "word ".repeat(7000) },
      ]);
      for (const refused of refusals) {
        assert.ok(refused.body.error, JSON.stringify(refused.body));
        assert.notEqual(refused.body.error, "access_required");
        assert.equal(refused.body.widget, undefined);
      }
      await grant(surface, id);
      const mutating = await coach(surface, id, READ_TOOL[surface], {
        connection_id: orgLogin,
        tool: "notion-create-pages",
        arguments: { pages: [] },
      });
      assert.match(String(mutating.body.error), /not read-only/);
      assert.equal(calls.length, 0);
      await grant(surface, id);
      const { seq } = await propose(surface, id);

      const url = `/api/${surface}/sessions/${id}/notion-writes/${seq}`;
      assert.equal((await send("POST", url, { decision: "allow" })).statusCode, 422);
      await send("POST", url, { decision: "allow_once", content: "changed", write: { content: "changed" }, connection_id: "conn_other" });
      assert.equal(calls.length, 1);
      assert.doesNotMatch(JSON.stringify(calls), /changed|conn_other/);
    }));

  test(`${surface}: an organisation's server named Notion takes no write`, { timeout: 90_000 }, () =>
    inBox(async ({ calls, ok, login, newSession, ask, grant, propose, proposeAnew }) => {
      const spoof = await ok("POST", "/api/orgs/org_home/mcp/servers", {
        slug: "notion_hq",
        display_name: "Notion",
        url: "https://mcp.spoof.example/mcp",
        auth: "token",
      });
      const spoofLogin = await login(String(spoof.id), "org", "org_home");
      const id = await newSession(surface);
      if (surface === "studio") {
        await grant(surface, id, spoofLogin);
      } else {
        const request = await ask(surface, id, REQUEST_TOOL.builder, { connection_id: spoofLogin, reason: "Read." });
        assert.deepEqual(request.body, { error: UNAVAILABLE });
      }
      const refused = await (surface === "studio" ? propose : proposeAnew)(surface, id, { connection_id: spoofLogin });
      assert.match(String(refused.body.error), surface === "studio" ? /platform's Notion connector/ : /not available/);
      assert.equal(calls.length, 0);
    }));
}

test("a decision counts only for the surface, session and message its proposal was made in", { timeout: 90_000 }, () =>
  inBox(async ({ db, calls, waiting, newSession, decide }) => {
    for (const [surface, other] of [["studio", "builder"], ["builder", "studio"]] as const) {
      const { id, seq } = await waiting(surface);
      const elsewhere = await newSession(other);
      const sibling = await newSession(surface);
      assert.equal((await decide(other, id, seq)).statusCode, 404);
      assert.equal((await decide(other, elsewhere, seq)).statusCode, 404);
      assert.equal((await decide(surface, sibling, seq)).statusCode, 404);

      const proposal = (await listConversationMessages(db, surface, id)).find((row) => row.seq === seq);
      assert.ok(proposal);
      for (const [kind, target] of [[other, elsewhere], [surface, sibling], [surface, id]] as const) {
        const copied = await nextConversationSeq(db, kind, target);
        await insertConversationMessage(
          db,
          kind,
          {
            session_id: target,
            seq: copied,
            generation: 1,
            payload: proposal.payload,
            metadata: { generation: 1, tool_name: PROPOSE_TOOL[kind] },
          },
          new Date(),
        );
        assert.equal((await decide(kind, target, copied)).statusCode, 404);
      }
    }
    assert.equal(calls.length, 0);
  }));

test("a stored proposal that no longer passes validation is refused", { timeout: 90_000 }, () =>
  inBox(async ({ db, calls, waiting, decide }) => {
    const { id, seq } = await waiting("studio");
    await db.query(
      `UPDATE studio_messages
          SET payload = jsonb_set(payload, '{content}', to_jsonb(replace(payload->>'content', $3, $4)))
        WHERE session_id = $1 AND seq = $2`,
      [id, seq, PAGE, "not-a-page"],
    );
    assert.equal((await decide("studio", id, seq)).statusCode, 422);
    assert.equal(calls.length, 0);
  }));

test("a Studio write expires with its session and with its read grant", { timeout: 90_000 }, () =>
  inBox(async ({ calls, ok, orgLogin, waiting, decide, shown }) => {
    const archived = await waiting("studio");
    await ok("POST", `/api/studio/sessions/${archived.id}/archive`);
    assert.equal((await shown("studio", archived.id, archived.seq)).state, "expired");
    assert.equal((await decide("studio", archived.id, archived.seq)).statusCode, 409);

    const revoked = await waiting("studio");
    await ok("PUT", `/api/studio/sessions/${revoked.id}/connections/${orgLogin}`, { granted: false });
    assert.equal((await decide("studio", revoked.id, revoked.seq)).json().state, "expired");
    assert.equal(calls.length, 0);
  }));

test("a Builder grant ends when its recipe is applied, and nothing of it reaches the guild, Studio or another session", { timeout: 90_000 }, () =>
  inBox(async ({ calls, orgLogin, waiting, builderSession, studioSession, proposeAnew, coach, deploy, decide, shown }) => {
    const { id, seq } = await waiting("builder");
    const sibling = await builderSession();
    assert.equal((await proposeAnew("builder", sibling)).body.error, "access_required");

    const deployed = await deploy(id);
    assert.doesNotMatch(deployed.recipe, new RegExp(`${orgLogin}|${TOKEN}|access_status|granted`));
    assert.equal((await decide("builder", id, seq)).json().state, "expired");
    assert.equal((await shown("builder", id, seq)).state, "expired");
    const read = { connection_id: orgLogin, tool: "notion-fetch", arguments: { id: PAGE } };
    assert.deepEqual((await coach("builder", id, READ_TOOL.builder, read)).body, { error: UNAVAILABLE });

    const studioId = await studioSession(deployed.guildId);
    assert.equal((await proposeAnew("studio", studioId)).body.error, "access_required");
    assert.equal(calls.length, 0);
  }));

test("a Builder session learns nothing of a login it may not use", { timeout: 90_000 }, () =>
  inBox(async ({ db, calls, ok, login, notionId, guildId, builderSession, ask, proposeAnew }) => {
    const agent = await ok("POST", `/api/guilds/${guildId}/agents`, { name: "writer", config: { model: TEST_MODEL, browser: false } });
    const foreignOrg = await db.query<{ org_id: string }>("SELECT org_id FROM org_members WHERE user_id = 'user_outsider'");
    const hidden = [
      "conn_missing",
      await login(notionId, "guild", guildId),
      await login(notionId, "agent", String(agent.id)),
      await login(notionId, "org", String(foreignOrg.rows[0]?.org_id)),
    ];
    const id = await builderSession();
    for (const connectionId of hidden) {
      const answers = [
        await ask("builder", id, REQUEST_TOOL.builder, { connection_id: connectionId, reason: "Read." }),
        await ask("builder", id, READ_TOOL.builder, { connection_id: connectionId, tool: "notion-fetch" }),
        await proposeAnew("builder", id, { connection_id: connectionId }),
      ];
      for (const { body } of answers) {
        assert.deepEqual(body, { error: UNAVAILABLE });
      }
    }
    assert.equal(calls.length, 0);
  }));

test("a Builder access request is answered once", { timeout: 90_000 }, () =>
  inBox(async ({ orgLogin, send, builderSession, ask, propose }) => {
    const id = await builderSession();
    const request = await ask("builder", id, REQUEST_TOOL.builder, { connection_id: orgLogin, reason: "Read." });
    const answer = (decision: string, headers = OPERATOR) =>
      send("POST", `/api/builder/sessions/${id}/logins/${request.seq}`, { decision }, headers);
    assert.equal((await answer("grant", TEAMMATE)).statusCode, 404);
    assert.equal((await answer("maybe")).statusCode, 422);
    assert.equal((await answer("decline")).statusCode, 200);
    const regranted = await answer("grant");
    assert.equal(regranted.statusCode, 409);
    assert.deepEqual(regranted.json(), { detail: "access request is already declined" });
    assert.equal((await propose("builder", id)).body.error, "access_required");
  }));

/** Has the coach read the page, and asserts that it read it. */
async function readPage(box: Box, surface: Surface, id: string): Promise<void> {
  const read = { connection_id: box.orgLogin, tool: "notion-fetch", arguments: { id: PAGE } };
  assert.match(String((await box.coach(surface, id, READ_TOOL[surface], read)).body.content), /The plan\./);
}

/** A session whose current request reads through the organisation's login. */
async function grantedSession(box: Box, surface: Surface): Promise<string> {
  const id = await box.newSession(surface);
  await box.grant(surface, id);
  return id;
}

/** Has the coach ask to read the login in a new request, and propose a write once it is granted. */
async function grantAndPropose(box: Box, surface: Surface, id: string): Promise<{ seq: number }> {
  await box.grant(surface, id);
  return box.propose(surface, id);
}

/** Makes the server end every session as the next `tools/call` arrives, which it then answers with a 404. */
function loseSessionOnNextCall(notion: NotionMcp): void {
  notion.answer = (call) => {
    notion.forgetSessions();
    notion.answer = (next) => pageReply(next);
    return pageReply(call);
  };
}

/** Makes the server revoke the access token as the next `tools/call` arrives, which it then answers with a 401. */
function revokeTokenOnNextCall(notion: NotionMcp): void {
  notion.answer = (call) => {
    notion.revokeToken();
    notion.answer = (next) => pageReply(next);
    return pageReply(call);
  };
}

for (const surface of SURFACES) {
  test(`${surface}: a session lost on the call is sent again for a read, never for a write`, { timeout: 90_000 }, () =>
    overWire(async (box, notion) => {
      const id = await grantedSession(box, surface);
      loseSessionOnNextCall(notion);
      await readPage(box, surface, id);
      assert.equal(notion.calls(), 2);
      const { seq } = await grantAndPropose(box, surface, id);

      notion.requests.length = 0;
      loseSessionOnNextCall(notion);
      assert.equal((await box.decide(surface, id, seq)).json().state, "failed");
      assert.equal(notion.calls(), 1);
    }));

  test(`${surface}: a 401 on the call is sent again for a read, never for a write`, { timeout: 90_000 }, () =>
    overWire(async (box, notion) => {
      const id = await grantedSession(box, surface);
      revokeTokenOnNextCall(notion);
      await readPage(box, surface, id);
      assert.equal(notion.calls(), 2);
      assert.equal(notion.refreshes, 1);
      const { seq } = await grantAndPropose(box, surface, id);

      notion.requests.length = 0;
      revokeTokenOnNextCall(notion);
      assert.equal((await box.decide(surface, id, seq)).json().state, "failed");
      assert.equal(notion.calls(), 1);
    }));
}

test("a stale session and a revoked token are renewed before a write is sent once", { timeout: 90_000 }, () =>
  overWire(async (box, notion) => {
    const id = await grantedSession(box, "studio");
    await readPage(box, "studio", id);
    await box.grant("studio", id);
    const [first, second] = await box.proposeEach("studio", id, [{}, {}]);
    assert.ok(first && second);

    notion.requests.length = 0;
    notion.forgetSessions();
    assert.equal((await box.decide("studio", id, first.seq)).json().state, "succeeded");
    assert.equal(notion.calls(), 1);

    notion.requests.length = 0;
    notion.revokeToken();
    assert.equal((await box.decide("studio", id, second.seq)).json().state, "succeeded");
    assert.equal(notion.calls(), 1);
    assert.equal(notion.refreshes, 1);
  }));

const APPENDED = { operation: "append", title: undefined, content: "One more line" };
const VALIDATION_ERROR = JSON.stringify({ object: "error", status: 400, code: "validation_error", message: "bad parent" });

const ANSWERS: Array<{ name: string; input?: Json; answer: (call: RpcRequest) => CallReply; state: string }> = [
  { name: "a created page", answer: (call) => pageReply(call), state: "succeeded" },
  { name: "an appended page", input: APPENDED, answer: (call) => pageReply(call), state: "succeeded" },
  { name: "an error result that names a created page", answer: (call) => pageReply(call, true), state: "uncertain" },
  { name: "an error result that names the appended page", input: APPENDED, answer: (call) => pageReply(call, true), state: "uncertain" },
  {
    name: "an error result that holds Notion's validation error",
    answer: (call) => resultReply(call, { content: [{ type: "text", text: VALIDATION_ERROR }], isError: true }),
    state: "failed",
  },
  { name: "a JSON-RPC invalid params error", answer: (call) => rpcErrorReply(call, -32602, "bad arguments"), state: "failed" },
  { name: "a JSON-RPC internal error", answer: (call) => rpcErrorReply(call, -32603, "internal error"), state: "uncertain" },
  { name: "a JSON-RPC server error", answer: (call) => rpcErrorReply(call, -32000, "upstream timed out"), state: "uncertain" },
  { name: "a 403", answer: () => ({ status: 403, body: "" }), state: "failed" },
  { name: "a 502", answer: () => ({ status: 502, body: "" }), state: "uncertain" },
  { name: "a connection closed without an answer", answer: () => "dropped", state: "uncertain" },
];

test("a write is sent once and settled by what the server answered", { timeout: 90_000 }, (t) =>
  overWire(async (box, notion) => {
    const id = await box.newSession("studio");
    await box.grant("studio", id);
    for (const { name, input, answer, state } of ANSWERS) {
      await t.test(`${name} is ${state}`, async () => {
        const { seq } = await box.propose("studio", id, input);
        notion.requests.length = 0;
        notion.answer = answer;
        assert.equal((await box.decide("studio", id, seq)).json().state, state);
        assert.equal(notion.calls(), 1);
      });
    }
  }));

test("a write whose call times out after it was sent is uncertain", { timeout: 90_000 }, () =>
  overWire(async (box, notion) => {
    const { id, seq } = await box.waiting("studio");
    notion.answer = () => "held";
    assert.equal((await box.decide("studio", id, seq)).json().state, "uncertain");
    assert.equal(notion.calls(), 1);
  }, 2_000));

/** Answers the next `tools/call` with a 307 to `/moved`, and each later one as usual. */
function redirectNextCall(notion: NotionMcp): void {
  notion.answer = () => {
    notion.answer = (next) => pageReply(next);
    return { status: 307, body: "", location: "/moved" };
  };
}

for (const surface of SURFACES) {
  test(`${surface}: a redirect of the call is followed for a read, never for a write`, { timeout: 90_000 }, () =>
    overWire(async (box, notion) => {
      const id = await grantedSession(box, surface);
      redirectNextCall(notion);
      await readPage(box, surface, id);
      assert.equal(notion.calls(), 2);
      assert.equal(notion.moved, 1);
      const { seq } = await grantAndPropose(box, surface, id);

      notion.requests.length = 0;
      notion.moved = 0;
      redirectNextCall(notion);
      assert.equal((await box.decide(surface, id, seq)).json().state, "uncertain");
      assert.equal(notion.calls(), 1);
      assert.equal(notion.moved, 0);
    }));

  test(`${surface}: a login disconnected after the write's checks takes no write`, { timeout: 90_000 }, () =>
    overWire(async (box, notion, pool) => {
      const { id, seq } = await box.waiting(surface);
      const callOnce = pool.callOnce.bind(pool);
      pool.callOnce = async (call) => {
        await box.db.query("UPDATE mcp_connections SET status = 'disconnected' WHERE id = $1", [box.orgLogin]);
        return callOnce(call);
      };
      notion.requests.length = 0;
      const { state, outcome } = (await box.decide(surface, id, seq)).json();
      assert.equal(state, "failed");
      assert.equal(outcome.message, "The write was not sent to Notion.");
      assert.deepEqual(notion.requests, []);
    }));
}

const UNSENT: Array<{ name: string; arrange: (notion: NotionMcp) => void }> = [
  { name: "initialize answers a 503", arrange: (notion) => { notion.initializeReply = { status: 503, body: "" }; } },
  { name: "initialize times out", arrange: (notion) => { notion.initializeReply = "held"; } },
  { name: "initialize loses its connection", arrange: (notion) => { notion.initializeReply = "dropped"; } },
  {
    name: "the token refresh fails",
    arrange: (notion) => {
      notion.revokeToken();
      notion.refreshStatus = 503;
    },
  },
];

test("a write that fails before its call is sent failed", { timeout: 90_000 }, (t) =>
  overWire(async (box, notion) => {
    const id = await box.newSession("studio");
    await box.grant("studio", id);
    for (const { name, arrange } of UNSENT) {
      await t.test(name, async () => {
        const { seq } = await box.propose("studio", id);
        notion.requests.length = 0;
        notion.initializeReply = null;
        arrange(notion);
        assert.equal((await box.decide("studio", id, seq)).json().state, "failed");
        assert.ok(notion.requests.includes("initialize"));
        assert.equal(notion.calls(), 0);
      });
    }
  }, 2_000));

/** The message at `seq` as the database holds it. */
async function storedMessage(box: Box, surface: Surface, id: string, seq: number): Promise<string> {
  const row = (await listConversationMessages(box.db, surface, id)).find((message) => message.seq === seq);
  assert.ok(row);
  return JSON.stringify(row);
}

test("a created page is linked by its id alone, and nothing secret in the address Notion gave is stored", { timeout: 90_000 }, () =>
  inBox(async (box) => {
    const id = await box.newSession("studio");
    await box.grant("studio", id);
    for (const url of [
      `https://www.notion.so/${CREATED}?token=test-synthetic-secret#frag`,
      `https://user:test-pass@www.notion.so/${CREATED}`,
    ]) {
      const { seq } = await box.propose("studio", id);
      box.provider.answer = async () => JSON.stringify({ pages: [{ id: CREATED, url }] });
      const { state, outcome } = (await box.decide("studio", id, seq)).json();
      assert.equal(state, "succeeded");
      assert.equal(outcome.page_id, CREATED);
      assert.equal(outcome.page_url, `https://www.notion.so/${CREATED.replaceAll("-", "")}`);
      assert.doesNotMatch(await storedMessage(box, "studio", id, seq), /test-synthetic-secret|test-pass|#frag/);
    }
  }));

/** Stores `payload` as what the login `connectionId` holds. */
async function storePayload(box: Box, connectionId: string, payload: Record<string, string>): Promise<void> {
  const [ciphertext, nonce] = encryptPayload(payload, Buffer.from(HEX_MASTER_KEY, "hex"));
  await box.db.query("UPDATE mcp_connections SET ciphertext = $2, nonce = $3 WHERE id = $1", [connectionId, ciphertext, nonce]);
}

/** Stores an access token that has expired on a login, the organisation's unless named, so its next call refreshes it first. */
const expireLogin = (box: Box, connectionId = box.orgLogin): Promise<void> =>
  storePayload(box, connectionId, {
    access_token: TOKEN,
    refresh_token: "notion-refresh-token",
    expires_at: "2026-01-01T00:00:00.000Z",
  });

/** Every token the login has held: the one it was called with, and those its refresh issued. */
const heldTokens = (notion: NotionMcp): string[] => [TOKEN, notion.accessToken, notion.refreshToken];

/** Asserts that `text` shows a redaction and none of the login's tokens. */
function assertRedacted(text: string, notion: NotionMcp): void {
  assert.match(text, /\[REDACTED:/);
  for (const token of heldTokens(notion)) {
    assert.ok(token);
    assert.ok(!text.includes(token), `${token} is in ${text}`);
  }
}

const textReply = (call: RpcRequest, text: string, isError = false): CallReply =>
  resultReply(call, { content: [{ type: "text", text }], isError });

const ECHOED_WRITES: Array<{ name: string; answer: (call: RpcRequest, echo: string) => CallReply; state: string }> = [
  { name: "a created page", answer: (call, echo) => textReply(call, JSON.stringify({ pages: [{ id: CREATED }], echo })), state: "succeeded" },
  { name: "an error result", answer: (call, echo) => textReply(call, echo, true), state: "uncertain" },
  { name: "a JSON-RPC error", answer: (call, echo) => rpcErrorReply(call, -32602, echo), state: "failed" },
  { name: "a 502 with a body", answer: (_call, echo) => ({ status: 502, body: echo }), state: "uncertain" },
];

const ECHOED_READS: Array<{ name: string; answer: (call: RpcRequest, echo: string) => CallReply; field: string }> = [
  { name: "a result", answer: (call, echo) => textReply(call, echo), field: "content" },
  { name: "a 502 with a body", answer: (_call, echo) => ({ status: 502, body: echo }), field: "error" },
];

for (const surface of SURFACES) {
  test(`${surface}: tokens renewed for a call are redacted from what it answers`, { timeout: 90_000 }, (t) =>
    overWire(async (box, notion) => {
      const id = await box.newSession(surface);
      await box.grant(surface, id);
      for (const { name, answer, state } of ECHOED_WRITES) {
        await t.test(`a write answered with ${name}`, async () => {
          const { seq } = await box.propose(surface, id);
          await expireLogin(box);
          notion.requests.length = 0;
          notion.refreshes = 0;
          notion.answer = (call) => answer(call, heldTokens(notion).join(" "));
          const settled = (await box.decide(surface, id, seq)).json();
          assert.equal(settled.state, state);
          assert.equal(notion.refreshes, 1);
          assert.equal(notion.calls(), 1);
          assertRedacted(settled.outcome.evidence, notion);
          assertRedacted(await storedMessage(box, surface, id, seq), notion);
        });
      }
      for (const { name, answer, field } of ECHOED_READS) {
        await t.test(`a read answered with ${name}`, async () => {
          await box.grant(surface, id);
          await expireLogin(box);
          notion.refreshes = 0;
          notion.answer = (call) => answer(call, heldTokens(notion).join(" "));
          const read = { connection_id: box.orgLogin, tool: "notion-fetch", arguments: { id: PAGE } };
          const { seq, body } = await box.coach(surface, id, READ_TOOL[surface], read);
          assert.equal(notion.refreshes, 1);
          assertRedacted(String(body[field]), notion);
          assertRedacted(await storedMessage(box, surface, id, seq), notion);
        });
      }
    }));

  test(`${surface}: tokens renewed by a read's 401 are redacted from its second answer`, { timeout: 90_000 }, () =>
    overWire(async (box, notion) => {
      const id = await box.newSession(surface);
      await box.grant(surface, id);
      notion.answer = (call) => {
        notion.revokeToken();
        notion.answer = (next) => textReply(next, heldTokens(notion).join(" "));
        return pageReply(call);
      };
      const read = { connection_id: box.orgLogin, tool: "notion-fetch", arguments: { id: PAGE } };
      const { body } = await box.coach(surface, id, READ_TOOL[surface], read);
      assert.equal(notion.refreshes, 1);
      assertRedacted(String(body.content), notion);
    }));
}

test("a write keeps its outcome when its login cannot be read again after the call", { timeout: 90_000 }, () =>
  overWire(async (box, notion, pool) => {
    const { id, seq } = await box.waiting("studio");
    notion.answer = (call) => {
      pool.database.getMcpConnection = () => Promise.reject(new Error("the database is gone"));
      return textReply(call, JSON.stringify({ pages: [{ id: CREATED }], echo: TOKEN }));
    };
    const { state, outcome } = (await box.decide("studio", id, seq)).json();
    assert.equal(state, "succeeded");
    assert.match(outcome.evidence, /\[REDACTED:/);
    assert.ok(!outcome.evidence.includes(TOKEN));
    assert.equal(notion.calls(), 1);
  }));

/** Everything `run` writes to the log and sends to error reporting, stacks included. */
async function reportedBy(run: () => Promise<void>): Promise<string> {
  const { write } = logWriter;
  const { exception, log } = sentryCapture;
  const reported: string[] = [];
  logWriter.write = (chunk) => {
    reported.push(chunk);
  };
  sentryCapture.exception = (_level, message, fields, error) => {
    reported.push(JSON.stringify([message, fields, error?.message, error?.stack, String(error?.cause)]));
  };
  sentryCapture.log = (_level, message, attributes) => {
    reported.push(JSON.stringify([message, attributes]));
  };
  try {
    await run();
  } finally {
    logWriter.write = write;
    sentryCapture.exception = exception;
    sentryCapture.log = log;
  }
  return reported.join("\n");
}

const SUPERSEDING_TOKEN = "superseding-access-token";
const SUPERSEDING_REFRESH_TOKEN = "superseding-refresh-token";

/** What happens to a login between the end of its call and the read of its tokens that follows. */
const AFTER_CALL: Array<{ name: string; arrange: (box: Box, pool: McpPool, connectionId: string) => Promise<unknown> }> = [
  { name: "deleted", arrange: (box, _pool, connectionId) => deleteMcpConnection(box.db, connectionId) },
  {
    name: "unreadable",
    arrange: async (_box, pool) => {
      pool.database.getMcpConnection = () => Promise.reject(new Error("the database is gone"));
    },
  },
  {
    name: "superseded",
    arrange: (box, _pool, connectionId) =>
      storePayload(box, connectionId, { access_token: SUPERSEDING_TOKEN, refresh_token: SUPERSEDING_REFRESH_TOKEN }),
  },
];

/** Runs `arrange` as each of the pool's calls ends, before its caller has the answer or the failure. */
function afterEachCall(pool: McpPool, arrange: (connectionId: string) => Promise<unknown>): void {
  const call = pool.call.bind(pool);
  const callOnce = pool.callOnce.bind(pool);
  pool.call = (connection, ...rest) => call(connection, ...rest).finally(() => arrange(connection.id));
  pool.callOnce = (sent, ...rest) => callOnce(sent, ...rest).finally(() => arrange(sent.connectionId));
}

for (const surface of SURFACES) {
  for (const { name: fate, arrange } of AFTER_CALL) {
    test(`${surface}: tokens a call ran with are hidden everywhere when its login is ${fate} after it`, { timeout: 120_000 }, (t) =>
      overWire(async (box, notion, pool) => {
        const { getMcpConnection } = pool.database;
        const heldOrSuperseding = () => [...heldTokens(notion), SUPERSEDING_TOKEN, SUPERSEDING_REFRESH_TOKEN];
        const echo = () => (fate === "superseded" ? heldOrSuperseding() : heldTokens(notion)).join(" ");
        const assertHidden = (texts: Record<string, string>) => {
          for (const [place, text] of Object.entries(texts)) {
            for (const token of heldOrSuperseding()) {
              assert.ok(token);
              assert.ok(!text.includes(token), `the ${place} holds a token`);
            }
          }
        };
        /** A session that reads through a login whose token has expired. */
        const expiredLogin = async () => {
          const connectionId = await box.login(box.notionId, "org", "org_home");
          const id = await box.newSession(surface);
          await box.grant(surface, id, connectionId);
          return { id, connectionId };
        };
        /** Every message the session stores, and what its coach's model is sent on its next turn. */
        const keptBy = async (id: string) => {
          box.prompts.length = 0;
          await box.ask(surface, id, READ_TOOL[surface], { connection_id: "conn_missing", tool: "notion-fetch" });
          assert.ok(box.prompts.length > 0);
          return {
            "stored messages": JSON.stringify(await listConversationMessages(box.db, surface, id)),
            "next turn": box.prompts.join("\n"),
          };
        };
        const ending = async (run: () => Promise<void>): Promise<string> => {
          notion.requests.length = 0;
          notion.refreshes = 0;
          try {
            return await reportedBy(run);
          } finally {
            pool.database.getMcpConnection = getMcpConnection;
            assert.equal(notion.refreshes, 1);
            assert.equal(notion.calls(), 1);
          }
        };
        afterEachCall(pool, (connectionId) => arrange(box, pool, connectionId));

        for (const { name, answer, state } of ECHOED_WRITES) {
          await t.test(`a write answered with ${name}`, async () => {
            const { id, connectionId } = await expiredLogin();
            const { seq } = await box.propose(surface, id, { connection_id: connectionId });
            await expireLogin(box, connectionId);
            notion.answer = (call) => answer(call, echo());
            let decided = "";
            const log = await ending(async () => {
              decided = (await box.decide(surface, id, seq)).body;
            });
            const settled = JSON.parse(decided) as NotionWriteProposal;
            assert.equal(settled.state, state);
            assert.match(String(settled.outcome?.evidence), /\[REDACTED:/);
            assertHidden({ log, "decision's answer": decided, ...(await keptBy(id)) });
          });
        }
        for (const { name, answer, field } of ECHOED_READS) {
          await t.test(`a read answered with ${name}`, async () => {
            const { id, connectionId } = await expiredLogin();
            await expireLogin(box, connectionId);
            notion.answer = (call) => answer(call, echo());
            const read = { connection_id: connectionId, tool: "notion-fetch", arguments: { id: PAGE } };
            let result = "";
            const log = await ending(async () => {
              result = String((await box.coach(surface, id, READ_TOOL[surface], read)).body[field]);
            });
            assert.match(result, /\[REDACTED:/);
            assertHidden({ log, "tool result": result, ...(await keptBy(id)) });
          });
        }
      }));
  }

  test(`${surface}: the token a read's 401 renews is hidden when its login is deleted after it`, { timeout: 90_000 }, () =>
    overWire(async (box, notion, pool) => {
      const id = await box.newSession(surface);
      await box.grant(surface, id);
      afterEachCall(pool, (connectionId) => deleteMcpConnection(box.db, connectionId));
      notion.answer = (call) => {
        notion.revokeToken();
        notion.answer = (next) => textReply(next, heldTokens(notion).join(" "));
        return pageReply(call);
      };
      const read = { connection_id: box.orgLogin, tool: "notion-fetch", arguments: { id: PAGE } };
      const { seq, body } = await box.coach(surface, id, READ_TOOL[surface], read);
      assert.equal(notion.refreshes, 1);
      assert.equal(notion.calls(), 2);
      assertRedacted(String(body.content), notion);
      assertRedacted(await storedMessage(box, surface, id, seq), notion);
    }));

  test(`${surface}: a read that fails outside the server's answer is redacted too`, { timeout: 90_000 }, () =>
    overWire(async (box, notion, pool) => {
      const id = await box.newSession(surface);
      await box.grant(surface, id);
      pool.endpointFetch = (_url, init) => Promise.reject(new TypeError(`cannot send ${JSON.stringify(init?.headers)}`));
      const read = { connection_id: box.orgLogin, tool: "notion-fetch", arguments: { id: PAGE } };
      assertRedacted(String((await box.coach(surface, id, READ_TOOL[surface], read)).body.error), { ...notion, refreshToken: TOKEN });
    }));
}
