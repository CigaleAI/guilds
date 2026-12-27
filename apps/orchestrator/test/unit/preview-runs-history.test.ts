import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { repoRoot } from "../../src/lib/paths.js";
import { listProviderModels, streamCompletion } from "../../src/llm/client.js";
import { providerById } from "../../src/llm/providers.js";
import { nextRunAt } from "../../src/schedules/cron.js";
import { scheduleWakeUserMessage } from "../../src/schedules/item.js";
import {
  loadHistoryFixtureModule,
  loadHistoryModelModule,
  startHistoryModel,
  type HistoryChatMessage,
  type HistoryDecision,
  type HistoryModel,
  type HistoryTool,
  type HistoryToolCall,
} from "../helpers/runs-history.js";

const HOUR_MS = 60 * 60_000;
/** The slow wait of the server under test, and how often its stream carries a comment. */
const SLOW_MS = 300;
const COMMENT_MS = 50;

const { decideReply } = await loadHistoryModelModule();
const fixture = await loadHistoryFixtureModule();
let model: HistoryModel;

before(async () => {
  model = await startHistoryModel(SLOW_MS, COMMENT_MS);
});

after(() => model.close());

function decideOn(content: string): HistoryDecision {
  return decideReply({ messages: [{ role: "user", content }] });
}

/** What the model decides for a run a routine with this instruction wakes, as the orchestrator writes its message. */
function decideOnRoutine(instruction: string): HistoryDecision {
  const [wake] = scheduleWakeUserMessage({
    id: "sch_1",
    timing: { cron: "0 9 * * *", window: null },
    instruction,
    previousRunAt: null,
  });
  assert.ok(!Array.isArray(wake.content));
  return decideOn(wake.content);
}

test("a message with a test word is answered at once", () => {
  assert.deepEqual(decideOn("test-old-01"), { text: "scripted-model: done test-old-01", slow: false });
  assert.deepEqual(decideOn("please do test-a, thanks"), { text: "scripted-model: done test-a", slow: false });
});

test("a message with slow and a test word is answered after the slow wait", () => {
  for (const content of ["slow test-live", "test-live, but slow."]) {
    assert.deepEqual(decideOn(content), { text: "scripted-model: finished test-live", slow: true }, content);
  }
});

test("slow inside another word does not slow the reply", () => {
  for (const content of ["slowly test-a", "test-a-slow", "non-slow test-a"]) {
    assert.equal(decideOn(content).slow, false, content);
  }
});

test("a routine's wake-up is answered at once with the test word of its instruction", () => {
  assert.deepEqual(decideOnRoutine(fixture.ROUTINE.instruction), {
    text: "scripted-model: routine result test-daily-result",
    slow: false,
  });
  assert.deepEqual(decideOnRoutine("Write the slow test-a."), {
    text: "scripted-model: routine result test-a",
    slow: false,
  });
});

test("a message without a test word is answered with the words the model understands", () => {
  for (const content of ["hello", "slow", "latest-a", "@test-runs-dev", "test-"]) {
    const { text, slow } = decideOn(content);
    assert.match(text, /^scripted-model: I understand a word that starts with test-/, content);
    assert.equal(slow, false, content);
  }
  assert.match(decideOnRoutine("Say hello.").text, /I understand/);
});

/** The tools of a request that offers the one the model reads a note with. */
const NOTE_TOOLS: HistoryTool[] = ["note_find", "note_get"].map((name) => ({ type: "function", function: { name } }));

/** The model's read of the missing note of a word. */
function missingRead(word: string): HistoryToolCall["function"] {
  return { name: "note_get", arguments: JSON.stringify({ path: `org/org_test_missing/test-missing-${word}.md` }) };
}

function decideWithTools(content: string, tools: HistoryTool[] | null = NOTE_TOOLS): HistoryDecision {
  return decideReply({ messages: [{ role: "user", content }], tools });
}

/** What the model decides once `call` has a tool result with this content. */
function decideOnResult(call: HistoryToolCall["function"], content: HistoryChatMessage["content"]): HistoryDecision {
  return decideReply({
    messages: [
      { role: "user", content: "slow fail test-a" },
      { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: call }] },
      { role: "tool", tool_call_id: "call_1", content },
    ],
    tools: NOTE_TOOLS,
  });
}

test("a message with fail and a test word reads a missing note at once", () => {
  for (const content of ["fail test-a", "test-a must fail."]) {
    assert.deepEqual(decideWithTools(content), { text: "", call: missingRead("test-a"), slow: false }, content);
  }
});

test("a message with slow, fail and a test word reads a missing note after the slow wait", () => {
  for (const content of ["slow fail test-a", "fail test-a, slow"]) {
    assert.deepEqual(decideWithTools(content), { text: "", call: missingRead("test-a"), slow: true }, content);
  }
});

test("fail inside another word calls no tool", () => {
  for (const content of ["failed test-a", "fail-x test-a", "non-fail test-a", "test-a-fail", "failure test-a"]) {
    const { text, call } = decideWithTools(content);
    assert.match(text, /^scripted-model: done test-a/, content);
    assert.equal(call, undefined, content);
  }
});

test("a failing read whose tool the request does not offer is answered with text that says so", () => {
  const text = "scripted-model: this run does not offer the tool note_get";
  for (const tools of [null, [], NOTE_TOOLS.slice(0, 1)]) {
    assert.deepEqual(decideWithTools("fail test-a", tools), { text, slow: false });
    assert.deepEqual(decideWithTools("slow fail test-a", tools), { text, slow: true });
  }
  assert.deepEqual(decideOn("fail test-a"), { text, slow: false });
});

test("offered tools change none of the replies without fail", () => {
  for (const content of ["test-a", "slow test-a", "hello", "fail", "slow fail"]) {
    assert.deepEqual(decideWithTools(content), decideOn(content), content);
    assert.equal(decideWithTools(content).call, undefined, content);
  }
  assert.equal(decideOnRoutine("Write how test-a can fail.").text, "scripted-model: routine result test-a");
});

test("the result of the model's own read is answered at once with the word it read", () => {
  for (const content of ["ERROR: artifact not found", [{ type: "text", text: "ERROR: no" }]]) {
    assert.deepEqual(decideOnResult(missingRead("test-a-1"), content), {
      text: "scripted-model: failed read test-a-1",
      slow: false,
    });
  }
  assert.deepEqual(decideOnResult(missingRead("test-a"), "org/o/a.md\n\ntext"), {
    text: "scripted-model: read test-a",
    slow: false,
  });
});

test("the result of a call that is not the model's read is answered with the words it understands", () => {
  const others = [
    { name: "note_find", arguments: missingRead("test-a").arguments },
    { name: "note_get", arguments: '{"path":"org/org_1/test-a.md"}' },
  ];
  for (const call of others) {
    assert.match(decideOnResult(call, "ERROR: no").text, /I understand/);
  }
  assert.match(
    decideReply({ messages: [{ role: "tool", tool_call_id: "call_9", content: "ERROR: test-a" }] }).text,
    /I understand/,
  );
});

test("only the last message decides, by the text of its parts", () => {
  assert.equal(
    decideReply({
      messages: [
        { role: "user", content: "slow test-a" },
        { role: "assistant", content: "scripted-model: finished test-a" },
        { role: "user", content: [{ type: "text", text: "test-b" }, { type: "image_url" }] },
      ],
    }).text,
    "scripted-model: done test-b",
  );
  assert.match(decideReply({ messages: [{ role: "assistant", content: "test-a" }] }).text, /I understand/);
  assert.match(decideReply({ messages: [] }).text, /I understand/);
});

test("the fixture holds twelve numbered chat messages and one bundle for each tester", () => {
  assert.equal(fixture.CHAT_MESSAGES.length, 12);
  assert.equal(fixture.CHAT_MESSAGES[0], "test-old-01");
  assert.equal(fixture.CHAT_MESSAGES[11], "test-old-12");
  assert.deepEqual(
    fixture.HISTORY_BUNDLES,
    ["test-runs-dev", "test-runs-lead", "test-runs-emmanuel"].map((name) => ({
      servedModel: name,
      agentModel: `local/${name}`,
      guildName: name,
      agentName: name,
    })),
  );
});

test("a slow reply takes twenty seconds, its stream never silent for as long", () => {
  assert.equal(fixture.SLOW_REPLY_MS, 20_000);
  assert.ok(fixture.KEEP_ALIVE_MS < fixture.SLOW_REPLY_MS);
});

test("the routine's cron wakes it daily, and not within 22 hours of its creation", () => {
  for (const time of ["2026-01-01T00:30:00Z", "2026-01-01T09:00:00Z", "2026-01-01T23:59:59Z"]) {
    const now = new Date(time);
    const cron = fixture.dailyCronLongAfter(now);
    const first = nextRunAt(now, cron);
    assert.ok(first.getTime() - now.getTime() > 22 * HOUR_MS, `${time}: ${cron}`);
    assert.equal(nextRunAt(first, cron).getTime() - first.getTime(), 24 * HOUR_MS);
  }
});

test("the Compose file serves the model at the fixture's host and port, on an internal network, and publishes none", () => {
  const compose = readFileSync(
    path.join(repoRoot(import.meta.url), "docker-compose.preview-runs-history.yml"),
    "utf8",
  );
  const { hostname, port } = new URL(fixture.RUNS_HISTORY_URL);
  assert.equal(port, String(fixture.RUNS_HISTORY_PORT));
  assert.ok(compose.includes(`- ${hostname}\n`));
  assert.ok(compose.includes(`http://127.0.0.1:${port}/health`));
  assert.match(compose, /^ {2}runs-history:\n {4}internal: true$/m);
  assert.doesNotMatch(compose, /^\s*ports:/m);
});

/** What the orchestrator's own client reads of one streamed reply: every delta, in order. */
async function streamedText(content: string, tester = "dev"): Promise<string> {
  const request = {
    model: `local/test-runs-${tester}`,
    messages: [{ role: "user" as const, content }],
    temperature: 0,
    max_tokens: 1000,
  };
  let deltas = "";
  for await (const [kind, value] of streamCompletion(request, { apiKey: "", baseURL: model.url })) {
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

/** Posts a completion request for the `dev` tester's model. */
function postCompletion(content: string, stream: boolean, signal: AbortSignal | null = null): Promise<Response> {
  const messages = [{ role: "user", content }];
  const body = JSON.stringify({ model: "test-runs-dev", messages, tools: NOTE_TOOLS, stream });
  return fetch(`${model.url}/chat/completions`, { method: "POST", body, signal });
}

test("the orchestrator's client reads each streamed reply whole", async () => {
  assert.equal(await streamedText("test-a"), "scripted-model: done test-a");
  assert.equal(await streamedText("slow test-b", "lead"), "scripted-model: finished test-b");
  assert.match(await streamedText("hello", "emmanuel"), /I understand/);
});

test("a slow stream opens at once and carries comments until its reply", async () => {
  const started = performance.now();
  const response = await postCompletion("slow test-alive", true);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.ok(performance.now() - started < SLOW_MS, "the headers come before the reply");
  assert.match(await response.text(), /^(: working\n\n){2,}data: /);
  assert.ok(performance.now() - started >= SLOW_MS - 5, "the reply comes after the slow wait");
});

test("a request that does not stream is answered with one completion", async () => {
  const response = await postCompletion("slow test-plain", false);
  const completion: { choices: Array<{ message: { content: string } }> } = JSON.parse(await response.text());
  assert.equal(completion.choices[0]?.message.content, "scripted-model: finished test-plain");
});

/** What a completion's one choice holds: its message, or in a stream's chunk its delta. */
type CompletionChoice = {
  message?: { role: string; content: string | null; tool_calls?: HistoryToolCall[] };
  delta?: { role?: string; content?: string | null; tool_calls?: Array<HistoryToolCall & { index: number }> };
  finish_reason: string | null;
};

/** The choices of a stream's chunks, in order. */
async function streamedChoices(response: Response): Promise<CompletionChoice[]> {
  const lines = (await response.text()).split("\n").filter((line) => line.startsWith("data: "));
  assert.equal(lines.pop(), "data: [DONE]");
  return lines.flatMap((line) => {
    const chunk: { choices: CompletionChoice[] } = JSON.parse(line.slice("data: ".length));
    return chunk.choices;
  });
}

test("a streamed tool call has its index, id, type, name and arguments, and finishes for tool calls", async () => {
  const [called, finished, ...others] = await streamedChoices(await postCompletion("fail test-a", true));
  const [call, ...otherCalls] = called?.delta?.tool_calls ?? [];
  assert.ok(call);
  assert.match(call.id, /^call_./);
  assert.deepEqual(called, {
    index: 0,
    delta: {
      role: "assistant",
      content: null,
      tool_calls: [{ index: 0, id: call.id, type: "function", function: missingRead("test-a") }],
    },
    finish_reason: null,
  });
  assert.deepEqual(finished, { index: 0, delta: {}, finish_reason: "tool_calls" });
  assert.deepEqual([otherCalls, others], [[], []]);
});

test("a tool call that does not stream is one message that finishes for tool calls", async () => {
  const response = await postCompletion("fail test-a", false);
  const completion: { choices: CompletionChoice[] } = JSON.parse(await response.text());
  const id = completion.choices[0]?.message?.tool_calls?.[0]?.id;
  assert.match(String(id), /^call_./);
  assert.deepEqual(completion.choices, [
    {
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ id, type: "function", function: missingRead("test-a") }],
      },
      finish_reason: "tool_calls",
    },
  ]);
});

test("a slow tool call's stream carries comments until the call", async () => {
  const started = performance.now();
  const response = await postCompletion("slow fail test-a", true);
  const body = await response.text();
  assert.match(body, /^(: working\n\n){2,}data: /);
  assert.match(body, /"finish_reason":"tool_calls"/);
  assert.ok(performance.now() - started >= SLOW_MS - 5, "the call comes after the slow wait");
});

test("replies of text keep their chunks and finish for stop", async () => {
  assert.deepEqual(await streamedChoices(await postCompletion("test-a", true)), [
    { index: 0, delta: { role: "assistant", content: "scripted-model: done test-a" }, finish_reason: null },
    { index: 0, delta: {}, finish_reason: "stop" },
  ]);
});

test("the orchestrator's client reads the streamed tool call whole", async () => {
  const request = {
    model: "local/test-runs-dev",
    messages: [{ role: "user" as const, content: "fail test-a" }],
    temperature: 0,
    max_tokens: 1000,
    tools: NOTE_TOOLS,
  };
  const finishReasons: string[] = [];
  for await (const [kind, value] of streamCompletion(request, { apiKey: "", baseURL: model.url })) {
    if (kind === "done") {
      finishReasons.push(value.metadata.finish_reason);
      assert.deepEqual(value.payload.tool_calls?.map((call) => call.function), [missingRead("test-a")]);
    }
  }
  assert.deepEqual(finishReasons, ["tool_calls"]);
});

test("a client that goes during the slow wait leaves the server answering", async () => {
  const client = new AbortController();
  const response = await postCompletion("slow test-gone", true, client.signal);
  client.abort();
  await assert.rejects(response.text());
  assert.equal(await streamedText("slow test-kept"), "scripted-model: finished test-kept");
});

test("the server lists each tester's model and refuses what is no completion request of one", async () => {
  const local = providerById("local");
  assert.ok(local);
  assert.deepEqual(await listProviderModels(local, { apiKey: "", baseURL: model.url }), [
    "test-runs-dev",
    "test-runs-lead",
    "test-runs-emmanuel",
  ]);
  for (const body of ["not json", "null", '{"model":"test-runs-dev"}', '{"model":"test-runs-nobody","messages":[]}']) {
    assert.equal((await fetch(`${model.url}/chat/completions`, { method: "POST", body })).status, 400, body);
  }
  assert.equal((await fetch(`${model.url}/other`)).status, 404);
  assert.equal((await fetch(new URL("/health", model.url))).status, 200);
});
