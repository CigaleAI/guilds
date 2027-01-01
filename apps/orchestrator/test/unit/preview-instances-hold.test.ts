import assert from "node:assert/strict";
import path from "node:path";
import { after, before, test } from "node:test";
import type { GroupMessageRow } from "../../src/db/group-chat.js";
import { groupChatUserMessage } from "../../src/groupchat/wake.js";
import { orchestratorRoot } from "../../src/lib/paths.js";
import type { FunctionTool } from "../../src/lib/tool-schema.js";
import { listProviderModels, streamCompletion } from "../../src/llm/client.js";
import { providerById } from "../../src/llm/providers.js";
import { composeSystemPrompt, hydrateStanding } from "../../src/prompts/index.js";
import { collectRunState } from "../../src/state/index.js";
import { groupPost } from "../../src/toolbox/group.js";
import { groupMessageRow } from "../helpers/group-chat.js";
import {
  loadHoldModelModule,
  startHoldingModel,
  type HoldChatMessage,
  type HoldDecision,
  type HoldingModel,
} from "../helpers/instances-hold.js";

const TOOLS: FunctionTool[] = [groupPost.schema];
const AGENT = "test-inst-dev";
const PEER = "test-free-dev";

const { decideReply } = await loadHoldModelModule();
let model: HoldingModel;

before(async () => {
  model = await startHoldingModel();
});

after(() => model.close());

function decideOn(content: string, tools: FunctionTool[] = TOOLS): HoldDecision {
  return decideReply({ messages: [{ role: "user", content }], tools });
}

function decidedText(decision: HoldDecision): string {
  assert.ok("text" in decision, JSON.stringify(decision));
  return decision.text;
}

/** An operator's message that tags the agent. */
function mentionRow(seq: number, words: string): GroupMessageRow {
  return groupMessageRow(seq, { content: `@${AGENT} ${words}`, tagged_names: [AGENT] });
}

/** A post of one of the guild's agents. */
function agentRow(seq: number, name: string, content: string): GroupMessageRow {
  return groupMessageRow(seq, { author_type: "agent", author_name: name, content });
}

/** The messages a group run of the agent sends its model, as the orchestrator writes them. */
function groupWakeMessages(rows: GroupMessageRow[], addressedSeqs: number[]): HoldChatMessage[] {
  const standing = hydrateStanding({
    systemPath: path.join(orchestratorRoot(import.meta.url), "src/prompts/system.md"),
    agentName: AGENT,
    agentId: "a_1",
  });
  const state = collectRunState(null, "home", AGENT, AGENT, {
    members: [AGENT, PEER].map((name) => ({ name, focus: "" })),
    historyRows: rows,
  });
  const [wake] = groupChatUserMessage({ rows, viewerId: "a_1", addressedSeqs });
  assert.ok(wake.role === "user" && !Array.isArray(wake.content));
  return [
    { role: "system", content: composeSystemPrompt(standing, "Read test-prompt.", state, "") },
    { role: "user", content: wake.content },
  ];
}

/** What the agent posts to the group chat when a run wakes to `rows`, the ones at `addressedSeqs` for it to consider. */
function postOnWake(addressedSeqs: number[], ...rows: GroupMessageRow[]): string | undefined {
  const decision = decideReply({ messages: groupWakeMessages(rows, addressedSeqs), tools: TOOLS });
  assert.ok("tool" in decision, JSON.stringify(decision));
  assert.equal(decision.tool, "group_post");
  return decision.arguments.content;
}

test("a message that asks to hold or to release a named hold is decided by its word and its name", () => {
  assert.deepEqual(decideOn("hold test-a"), { hold: "test-a" });
  assert.deepEqual(decideOn("please hold test-long-name-2, thanks"), { hold: "test-long-name-2" });
  assert.deepEqual(decideOn("release test-a."), { release: "test-a" });
});

test("a message that asks for no single hold or release is answered with the words the model understands", () => {
  for (const content of ["hello", "hold", "test-a", "hold a", "threshold test-a", "hold test-a then release test-a"]) {
    assert.match(decidedText(decideOn(content)), /^scripted-model: I understand "hold" or "release"/, content);
  }
});

test("a tool result is quoted up to 300 characters", () => {
  const messages: HoldChatMessage[] = [
    { role: "user", content: "hold test-a" },
    { role: "tool", tool_call_id: "call_1", content: "x".repeat(400) },
  ];
  assert.equal(decidedText(decideReply({ messages, tools: TOOLS })), `scripted-model: the tool returned: ${"x".repeat(300)}`);
});

test("a group wake posts the words of every message it must consider, in order", () => {
  assert.equal(
    postOnWake([1, 2], mentionRow(1, "test-ping-1"), mentionRow(2, "test-ping-2")),
    "scripted-model: read test-ping-1, test-ping-2",
  );
});

test("a group wake leaves out the words of the messages an earlier run was given", () => {
  assert.equal(
    postOnWake(
      [3, 4],
      mentionRow(1, "test-ping-0"),
      agentRow(2, AGENT, "scripted-model: read test-ping-0"),
      mentionRow(3, "test-ping-1"),
      mentionRow(4, "test-ping-2"),
    ),
    "scripted-model: read test-ping-1, test-ping-2",
  );
});

test("a mention sent while the agent's last run worked is read by the next one", () => {
  assert.equal(
    postOnWake(
      [2],
      mentionRow(1, "test-ping-1"),
      mentionRow(2, "test-ping-2"),
      agentRow(3, AGENT, "scripted-model: read test-ping-1"),
    ),
    "scripted-model: read test-ping-2",
  );
});

test("a post the run need not consider adds no words", () => {
  assert.equal(
    postOnWake([1], mentionRow(1, "test-ping-1"), agentRow(2, PEER, "scripted-model: read test-ping-1, test-other")),
    "scripted-model: read test-ping-1",
  );
});

test("a group wake whose messages hold or release something only posts", () => {
  assert.equal(postOnWake([1], mentionRow(1, "hold test-a")), "scripted-model: read test-a");
  assert.equal(postOnWake([1], mentionRow(1, "hello")), "scripted-model: read no test- word");
});

test("a group wake that is not offered group_post says so", () => {
  const messages = groupWakeMessages([mentionRow(1, "test-ping-1")], [1]);
  assert.match(decidedText(decideReply({ messages })), /the tool group_post is not offered/);
});

/** What the orchestrator's own client reads of one streamed reply: every delta, in order. */
async function streamedText(content: string, options: { tester?: string; url?: string; signal?: AbortSignal } = {}): Promise<string> {
  const { tester = "dev", url = model.url, signal } = options;
  const request = {
    model: `local/test-hold-${tester}`,
    messages: [{ role: "user" as const, content }],
    temperature: 0,
    max_tokens: 1000,
  };
  let deltas = "";
  for await (const [kind, value] of streamCompletion(request, { apiKey: "", baseURL: url }, signal)) {
    if (kind === "delta") {
      deltas += value;
    } else if (kind === "done") {
      assert.equal(value.payload.content, deltas);
      assert.equal(value.metadata.finish_reason, "stop");
      assert.ok(value.metadata.usage.input_tokens > 0);
    }
  }
  return deltas;
}

/** The body of a completion request that does not stream. */
function plainBody(content: string, tester = "dev"): string {
  return JSON.stringify({ model: `test-hold-${tester}`, messages: [{ role: "user", content }] });
}

function postCompletion(body: string, signal: AbortSignal | null = null): Promise<Response> {
  return fetch(`${model.url}/chat/completions`, { method: "POST", body, signal });
}

/** The text of a completion that does not stream. */
async function plainText(response: Response): Promise<string> {
  const completion: { choices: Array<{ message: { content: string } }> } = JSON.parse(await response.text());
  return completion.choices[0]?.message.content ?? "";
}

/** Sends `release <name>` until something is held as it; the reply that found it. */
async function releaseOnceHeld(name: string, tester = "dev"): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const text = await streamedText(`release ${name}`, { tester });
    if (!text.includes("nothing is held")) return text;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return assert.fail(`${name} was never held`);
}

test("a held stream says nothing until its name is released", async () => {
  const held = streamedText("hold test-one");
  assert.equal(await releaseOnceHeld("test-one"), "scripted-model: released test-one (1 held)");
  assert.equal(await held, "scripted-model: released test-one");
  assert.equal(await streamedText("release test-one"), "scripted-model: nothing is held as test-one");
});

test("a held request that does not stream is answered at its release", async () => {
  const held = postCompletion(plainBody("hold test-plain"));
  await releaseOnceHeld("test-plain");
  assert.equal(await plainText(await held), "scripted-model: released test-plain");
});

/** Opens a streamed request; resolves with its response once the headers came. */
function openStreamed(content: string, tester: string, signal: AbortSignal | null = null): Promise<Response> {
  const messages = [{ role: "user", content }];
  return postCompletion(JSON.stringify({ model: `test-hold-${tester}`, messages, stream: true }), signal);
}

test("a release ends every hold of its name on its own model, and no other", async () => {
  // The server holds a request in the same turn it sends the stream's headers.
  const [first, second, otherName, otherModel] = await Promise.all([
    openStreamed("hold test-many", "dev"),
    openStreamed("hold test-many", "dev"),
    openStreamed("hold test-kept", "dev"),
    openStreamed("hold test-many", "lead"),
  ]);
  assert.equal(await streamedText("release test-many", { tester: "emmanuel" }), "scripted-model: nothing is held as test-many");
  assert.equal(await streamedText("release test-many"), "scripted-model: released test-many (2 held)");
  for (const response of [first, second]) {
    assert.match(await response.text(), /scripted-model: released test-many/);
  }
  assert.equal(await streamedText("release test-kept"), "scripted-model: released test-kept (1 held)");
  assert.equal(await streamedText("release test-many", { tester: "lead" }), "scripted-model: released test-many (1 held)");
  await Promise.all([otherName.text(), otherModel.text()]);
});

test("a held stream's headers come at once and comments keep it alive, unread by the client", async () => {
  const brief = await startHoldingModel(200, 20);
  try {
    const body = JSON.stringify({
      model: "test-hold-dev",
      messages: [{ role: "user", content: "hold test-alive" }],
      stream: true,
    });
    const response = await fetch(`${brief.url}/chat/completions`, { method: "POST", body });
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.match(await response.text(), /^(: held\n\n){2,}data: /);
    assert.equal(
      await streamedText("hold test-alive", { url: brief.url }),
      "scripted-model: test-alive was never released",
    );
    assert.equal(await streamedText("release test-alive", { url: brief.url }), "scripted-model: nothing is held as test-alive");
  } finally {
    await brief.close();
  }
});

test("a client that goes drops its hold", async () => {
  const client = new AbortController();
  const response = await openStreamed("hold test-gone", "dev", client.signal);
  const kept = await openStreamed("hold test-gone", "dev");
  client.abort();
  await assert.rejects(response.text());
  // The server learns of the disconnect after the client does.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await streamedText("release test-gone"), "scripted-model: released test-gone (1 held)");
  await kept.text();
});

test("the server lists each tester's model and refuses what is no completion request of one", async () => {
  const local = providerById("local");
  assert.ok(local);
  assert.deepEqual(await listProviderModels(local, { apiKey: "", baseURL: model.url }), [
    "test-hold-dev",
    "test-hold-lead",
    "test-hold-emmanuel",
  ]);
  for (const body of ["not json", "null", '{"model":"test-hold-dev"}', plainBody("hello", "nobody")]) {
    assert.equal((await postCompletion(body)).status, 400);
  }
  assert.equal((await fetch(`${model.url}/other`)).status, 404);
  assert.equal((await fetch(new URL("/health", model.url))).status, 200);
});
