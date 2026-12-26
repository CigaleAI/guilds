// Checks the preview's rotating connector and scripted model over HTTP, without Docker and without
// the orchestrator.
//
//   node --test scripts/preview/fake-mcp/fake-mcp.test.mjs

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { FAKE_MODEL, TOOL_NAME } from "./fixture.mjs";
import { parseToolDelayMs, TOOL_DELAY_DEFAULT_MS, TOOL_DELAY_MAX_MS } from "./model.mjs";
import { createFakeMcpServer } from "./server.mjs";

const TOOL_DELAY_MS = 200;
const TOOL = { type: "function", function: { name: `testrotating_${TOOL_NAME}`, parameters: {} } };

function fakeToken() {
  return `fake_${randomBytes(16).toString("hex")}`;
}

/** A listening sidecar, closed when the test ends, with the requests the orchestrator makes of it. */
async function startSidecar(t, toolDelayMs = 0) {
  const tokens = { accessToken: fakeToken(), refreshToken: fakeToken() };
  const server = createFakeMcpServer(tokens, toolDelayMs);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const readJson = async (path, init) => (await fetch(`${base}${path}`, init)).json();
  return {
    ...tokens,
    base,
    server,
    readJson,
    rpc: (token, method, params = {}) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    refresh: (refreshToken) =>
      fetch(`${base}/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
      }),
    complete: (messages, options = {}, signal = undefined) =>
      fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        signal,
        body: JSON.stringify({ model: FAKE_MODEL, messages, tools: [TOOL], ...options }),
      }),
  };
}

const callOf = (mode) => ({ name: TOOL_NAME, arguments: { mode } });

test("discovery leads from the MCP endpoint to the token endpoint", async (t) => {
  const { base, readJson } = await startSidecar(t);
  const resource = await readJson("/.well-known/oauth-protected-resource/mcp");
  assert.deepEqual(resource, { resource: `${base}/mcp`, authorization_servers: [base] });
  const metadata = await readJson("/.well-known/oauth-authorization-server");
  assert.equal(metadata.token_endpoint, `${base}/token`);
});

test("a call is refused, renewed and answered once, and the log holds no token", async (t) => {
  const sidecar = await startSidecar(t);
  const { accessToken, refreshToken, rpc, refresh, readJson } = sidecar;

  assert.equal((await rpc(accessToken, "initialize")).status, 200);
  const listed = await (await rpc(accessToken, "tools/list")).json();
  assert.deepEqual(listed.result.tools.map(({ name }) => name), [TOOL_NAME]);
  assert.equal((await rpc(accessToken, "tools/call", callOf("failure"))).status, 401);

  const renewed = await (await refresh(refreshToken)).json();
  assert.notEqual(renewed.access_token, accessToken);
  assert.notEqual(renewed.refresh_token, refreshToken);
  assert.equal((await rpc(accessToken, "initialize")).status, 401);

  const failed = await rpc(renewed.access_token, "tools/call", callOf("failure"));
  const body = await failed.text();
  assert.equal(failed.status, 500);
  for (const token of [accessToken, renewed.access_token, refreshToken]) {
    assert.ok(body.slice(0, 200).includes(token));
  }
  const last = body.indexOf(renewed.refresh_token);
  assert.ok(last < 200 && last + renewed.refresh_token.length > 200, "a token lies across character 200");

  const log = await readJson("/calls");
  assert.deepEqual(
    log.calls.map(({ seq, authorised_by, outcome }) => [seq, authorised_by, outcome]),
    [[1, "A", "401"], [3, "B", "failure"]],
  );
  assert.deepEqual(
    log.exchanges.map(({ seq, refreshed, issued }) => [seq, refreshed, issued]),
    [[2, "A", "B"]],
  );

  // A repeated call and a spent refresh token are refused and logged.
  assert.equal((await rpc(renewed.access_token, "tools/call", callOf("failure"))).status, 401);
  assert.equal((await refresh(refreshToken)).status, 400);
  const repeated = await readJson("/calls");
  assert.equal(repeated.total, 3);
  assert.deepEqual(repeated.exchanges.at(-1).issued, null);
  assert.ok(!JSON.stringify(repeated).includes("fake_"));

  assert.deepEqual(
    (await readJson("/tokens")).map(({ label, access }) => [label, access]),
    [["A", accessToken], ["B", renewed.access_token]],
  );
  const emptied = await readJson("/calls/reset", { method: "POST" });
  assert.deepEqual(emptied, { total: 0, calls: [], exchanges: [], model: { requests: 0, tokens_seen: [] } });
});

test("a result is longer than 64 KiB and a token lies across the cut", async (t) => {
  const { refreshToken, rpc, refresh } = await startSidecar(t);
  const { access_token: token } = await (await refresh(refreshToken)).json();
  const { result } = await (await rpc(token, "tools/call", callOf("result"))).json();
  const [{ text }] = result.content;
  assert.ok(Buffer.byteLength(text) > 65_536);
  const across = text.lastIndexOf(token);
  assert.ok(across < 65_524 && across + token.length > 65_524);
});

test("the model makes one call for a message and quotes its result", async (t) => {
  const { accessToken, complete, readJson } = await startSidecar(t);
  const asked = [{ role: "user", content: "fixture" }];
  const first = (await (await complete(asked)).json()).choices[0];
  assert.equal(first.finish_reason, "tool_calls");
  assert.equal(first.message.tool_calls.length, 1);
  const [call] = first.message.tool_calls;
  assert.equal(call.function.name, TOOL.function.name);
  assert.deepEqual(JSON.parse(call.function.arguments), { mode: "failure" });

  const long = (await (await complete([{ role: "user", content: "fixture result" }])).json()).choices[0];
  assert.deepEqual(JSON.parse(long.message.tool_calls[0].function.arguments), { mode: "result" });

  const answered = [...asked, first.message, { role: "tool", tool_call_id: call.id, content: "ERROR: refused" }];
  const second = (await (await complete(answered)).json()).choices[0];
  assert.equal(second.message.tool_calls, undefined);
  assert.match(second.message.content, /ERROR: refused/);

  const streamed = await (await complete(asked, { stream: true })).text();
  assert.match(streamed, /"tool_calls"/);
  assert.ok(streamed.endsWith("data: [DONE]\n\n"));

  // A token cut short in what the model is sent is still seen.
  assert.deepEqual((await readJson("/calls")).model, { requests: 4, tokens_seen: [] });
  await complete([{ role: "user", content: `cut ${accessToken.slice(0, 20)}` }]);
  assert.deepEqual((await readJson("/calls")).model.tokens_seen, ["access A"]);
});

test("the model waits before its tool call and not before its answer to a result", async (t) => {
  const { complete } = await startSidecar(t, TOOL_DELAY_MS);
  const asked = [{ role: "user", content: "fixture" }];
  // `fetch` settles on the response's headers, so this times its first bytes.
  const timed = async (messages, options) => {
    const started = performance.now();
    const response = await complete(messages, options);
    const waited = performance.now() - started;
    return { waited, body: await response.text() };
  };
  for (const stream of [false, true]) {
    const call = await timed(asked, { stream });
    assert.match(call.body, /"tool_calls"/);
    // A timer may fire up to a millisecond early.
    assert.ok(call.waited >= TOOL_DELAY_MS - 1, `the call came after ${call.waited} ms`);
    const reply = await timed([...asked, { role: "tool", tool_call_id: "call_1", content: "done" }], { stream });
    assert.match(reply.body, /the tool returned: done/);
    assert.ok(reply.waited < TOOL_DELAY_MS, `the reply came after ${reply.waited} ms`);
  }
});

test("a client that leaves during the wait is sent nothing", async (t) => {
  const { server, complete } = await startSidecar(t, TOOL_DELAY_MS);
  const client = new AbortController();
  const requested = once(server, "request");
  const answer = assert.rejects(complete([{ role: "user", content: "fixture" }], {}, client.signal), { name: "AbortError" });
  const [, res] = await requested;
  const closed = once(res, "close");
  await sleep(TOOL_DELAY_MS / 4);
  client.abort();
  await Promise.all([answer, closed]);
  await sleep(TOOL_DELAY_MS * 1.5);
  assert.equal(res.headersSent, false);
});

test("the wait is a whole number of milliseconds up to its cap", () => {
  assert.equal(parseToolDelayMs(undefined), TOOL_DELAY_DEFAULT_MS);
  assert.equal(parseToolDelayMs("0"), 0);
  assert.equal(parseToolDelayMs("30000"), TOOL_DELAY_MAX_MS);
  for (const value of ["-1", "30001", "abc", "1.5", ""]) {
    assert.throws(() => parseToolDelayMs(value), /FAKE_MODEL_TOOL_DELAY_MS must be a whole number/);
  }
});
