// Checks the preview's scripted coach over HTTP, without Docker and without the orchestrator.
//
//   node --test scripts/preview/fake-coach/fake-coach.test.mjs

import assert from "node:assert/strict";
import net from "node:net";
import { after, before, test } from "node:test";
import { COACH_MODEL } from "./fixture.mjs";
import { createFakeCoachServer } from "./server.mjs";

const OFFERED = ["studio_list_guilds", "studio_focus_guild"];
const tools = OFFERED.map((name) => ({ type: "function", function: { name, parameters: {} } }));

const server = createFakeCoachServer();
/** The port of every connection this process opens, the server's included. */
const connectedPorts = new Set();
const connect = net.Socket.prototype.connect;
let base;

before(async () => {
  net.Socket.prototype.connect = function (...args) {
    const [options] = Array.isArray(args[0]) ? args[0] : args;
    connectedPorts.add(Number(options.port ?? options));
    return connect.apply(this, args);
  };
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  net.Socket.prototype.connect = connect;
  server.closeAllConnections();
  server.close();
});

function complete(messages, options = {}) {
  return fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: COACH_MODEL, messages, tools, ...options }),
  });
}

async function choiceOf(messages, options) {
  const { choices } = await (await complete(messages, options)).json();
  assert.equal(choices.length, 1);
  return choices[0];
}

const asked = (content) => [{ role: "system", content: "You are the coach." }, { role: "user", content }];

function assertHelp({ message, finish_reason }, offered = OFFERED) {
  assert.equal(finish_reason, "stop");
  assert.equal(message.tool_calls, undefined);
  assert.match(message.content, /send `fake: <tool> <JSON arguments>`/);
  assert.deepEqual([...message.content.matchAll(/^- `(.+)`$/gm)].map(([, name]) => name), offered);
}

test("the listing names the model", async () => {
  const { data } = await (await fetch(`${base}/v1/models`)).json();
  assert.deepEqual(data.map(({ id }) => id), [COACH_MODEL]);
});

test("a directive makes exactly one call of the tool it names", async () => {
  for (const [content, name, args] of [
    ["fake: list_guilds {}", "studio_list_guilds", {}],
    ['fake: focus_guild {"guild_id": "guild_1"}', "studio_focus_guild", { guild_id: "guild_1" }],
    ['  fake: focus_guild {\n  "guild_id": null\n}\n', "studio_focus_guild", { guild_id: null }],
    [[{ type: "text", text: "fake: list_guilds {}" }], "studio_list_guilds", {}],
  ]) {
    const { message, finish_reason } = await choiceOf(asked(content));
    assert.equal(finish_reason, "tool_calls");
    assert.equal(message.tool_calls.length, 1);
    assert.equal(message.tool_calls[0].function.name, name);
    assert.deepEqual(JSON.parse(message.tool_calls[0].function.arguments), args);
  }
});

test("a tool the request does not offer is never called", async () => {
  assertHelp(await choiceOf(asked("fake: edit_file_access {}")));
  assertHelp(await choiceOf(asked("fake: list_guilds {}"), { tools: [] }), []);
  assertHelp(await choiceOf(asked("fake: list_guilds {}"), { tools: undefined }), []);
});

test("an unknown or malformed directive gets the help text", async () => {
  for (const content of [
    "hello",
    "fake:",
    "fake: list_guilds",
    "fake: list_guilds []",
    "fake: focus_guild {guild_id: 1}",
    'fake: focus_guild {"guild_id": "a"} and more',
    "please fake: list_guilds {}",
    "fake: studio_list_guilds {}",
  ]) {
    assertHelp(await choiceOf(asked(content)));
  }
});

test("only the last message is a directive", async () => {
  assertHelp(await choiceOf([...asked("fake: list_guilds {}"), { role: "user", content: "Applied." }]));
});

test("a tool result is quoted, bounded, and answered with no call", async () => {
  const messages = asked("fake: list_guilds {}");
  const { message } = await choiceOf(messages);
  const answerTo = (content) =>
    choiceOf([...messages, message, { role: "tool", tool_call_id: message.tool_calls[0].id, content }]);

  const quoted = await answerTo('{"guilds":["test-a"]}');
  assert.equal(quoted.finish_reason, "stop");
  assert.equal(quoted.message.tool_calls, undefined);
  assert.match(quoted.message.content, /studio_list_guilds returned:[\s\S]*"test-a"/);

  const directive = await answerTo("fake: list_guilds {}");
  assert.equal(directive.message.tool_calls, undefined);

  const long = await answerTo("x".repeat(100_000));
  assert.ok(long.message.content.length < 13_000);
  assert.match(long.message.content, /\[cut\]/);
});

test("a stream carries the same call and the same text", async () => {
  for (const content of ['fake: focus_guild {"guild_id":"guild_1"}', "hello"]) {
    const whole = await choiceOf(asked(content));
    const response = await complete(asked(content), { stream: true });
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    const events = (await response.text()).trim().split("\n\n").map((event) => event.replace(/^data: /, ""));
    assert.equal(events.pop(), "[DONE]");
    const chunks = events.map((event) => JSON.parse(event));
    assert.ok(chunks.every((chunk) => chunk.object === "chat.completion.chunk"));
    const [first, second, usage] = chunks;
    assert.equal(first.choices[0].delta.content, whole.message.content);
    assert.deepEqual(
      first.choices[0].delta.tool_calls,
      whole.message.tool_calls?.map((call, index) => ({ index, ...call })),
    );
    assert.equal(second.choices[0].finish_reason, whole.finish_reason);
    assert.ok(usage.usage.total_tokens > 0);
  }
});

test("a body that is not JSON is a 400 and an unknown route a 404", async () => {
  assert.equal((await fetch(`${base}/v1/chat/completions`, { method: "POST", body: "{" })).status, 400);
  assert.equal((await fetch(`${base}/v1/embeddings`)).status, 404);
});

test("the server opened no connection of its own", () => {
  assert.deepEqual([...connectedPorts], [server.address().port]);
});
