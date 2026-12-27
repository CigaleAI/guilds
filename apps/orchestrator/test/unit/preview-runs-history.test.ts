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
  type HistoryDecision,
  type HistoryModel,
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
  const body = JSON.stringify({ model: "test-runs-dev", messages: [{ role: "user", content }], stream });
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
