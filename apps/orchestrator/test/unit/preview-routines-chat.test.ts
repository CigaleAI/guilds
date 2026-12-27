import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FunctionTool } from "../../src/lib/tool-schema.js";
import { listProviderModels, streamCompletion } from "../../src/llm/client.js";
import type { Completion } from "../../src/llm/completion.js";
import { providerById } from "../../src/llm/providers.js";
import { scheduleCreateCron, scheduleDelete, scheduleList } from "../../src/toolbox/schedule.js";
import {
  loadModelModule,
  startScriptedModel,
  type ChatMessage,
  type ScriptedModel,
  type ScriptedReply,
} from "../helpers/routines-chat.js";

/** The tools as a run offers them. */
const TOOLS: FunctionTool[] = [scheduleCreateCron.schema, scheduleList.schema, scheduleDelete.schema];
const CREATE = "create test-hourly every hour UTC";
const DELETE = "delete test-hourly";
const LISTED = [
  "sch_01KEEP  0 0 1 6 *  At 00:00 on 1 June  next 2027-06-01T00:00:00Z\ntest-keep-dev",
  "sch_01LONG  0 * * * *  Every hour  next 2026-12-27T10:00:00Z\ntest-hourly-long",
  "sch_01HOUR  0 * * * *  Every hour  next 2026-12-27T10:00:00Z\ntest-hourly",
  "remaining_tool_calls: 99",
].join("\n\n");

const { decideReply } = await loadModelModule();
let model: ScriptedModel;

before(async () => {
  model = await startScriptedModel();
});

after(() => model.close());

function userMessage(content: string): ChatMessage {
  return { role: "user", content };
}

/** A user's message, the call of `tool` it led to, and what the tool returned. */
function calledTool(asked: string, tool: string, result: string): ChatMessage[] {
  const call = { id: "call_1", type: "function" as const, function: { name: tool, arguments: "{}" } };
  return [
    userMessage(asked),
    { role: "assistant", content: null, tool_calls: [call] },
    { role: "tool", tool_call_id: call.id, content: result },
  ];
}

function replyText(reply: ScriptedReply): string {
  assert.ok("text" in reply, JSON.stringify(reply));
  return reply.text;
}

test("a request to create a named routine calls the create tool with every argument its schema requires", () => {
  const reply = decideReply({ messages: [userMessage(CREATE)], tools: TOOLS });
  assert.deepEqual(reply, {
    tool: "routines_create_cron",
    arguments: {
      cron: "0 * * * *",
      description: "test-hourly",
      instruction: "test fixture routine; reply ok",
    },
  });
  assert.deepEqual(
    Object.keys("arguments" in reply ? reply.arguments : {}).toSorted(),
    [...(scheduleCreateCron.schema.function.parameters.required ?? [])].toSorted(),
  );
});

test("a create tool that requires an argument the model has no value for is not called", () => {
  const { name, description } = scheduleCreateCron.schema.function;
  const parameters = { type: "object", properties: { colour: { type: "string" } }, required: ["colour"] };
  const tools: FunctionTool[] = [{ type: "function", function: { name, description, parameters } }];
  assert.match(replyText(decideReply({ messages: [userMessage(CREATE)], tools })), /requires colour/);
});

test("a request to delete a named routine lists, then deletes the routine of exactly that name", () => {
  assert.deepEqual(decideReply({ messages: [userMessage(DELETE)], tools: TOOLS }), {
    tool: "routines_list",
    arguments: {},
  });
  assert.deepEqual(decideReply({ messages: calledTool(DELETE, "routines_list", LISTED), tools: TOOLS }), {
    tool: "routines_delete",
    arguments: { schedule_id: "sch_01HOUR" },
  });
});

test("a routine the list does not have is answered with text", () => {
  for (const listed of ["no schedules", LISTED.replace(/test-hourly$/m, "test-other")]) {
    const text = replyText(decideReply({ messages: calledTool(DELETE, "routines_list", listed), tools: TOOLS }));
    assert.match(text, /no routine is named test-hourly/);
  }
});

test("a tool that is not offered is named and never called", () => {
  const cases: Array<[string, ChatMessage[], FunctionTool[] | undefined]> = [
    ["routines_create_cron", [userMessage(CREATE)], [scheduleList.schema, scheduleDelete.schema]],
    ["routines_list", [userMessage(DELETE)], [scheduleCreateCron.schema]],
    ["routines_delete", calledTool(DELETE, "routines_list", LISTED), [scheduleList.schema]],
    ["routines_create_cron", [userMessage(CREATE)], undefined],
  ];
  for (const [name, messages, tools] of cases) {
    const text = replyText(decideReply(tools ? { messages, tools } : { messages }));
    assert.ok(text.includes(`the tool ${name} is not offered`), text);
  }
});

test("any other tool result is quoted up to 300 characters", () => {
  const messages = calledTool(DELETE, "routines_delete", "x".repeat(400));
  assert.equal(
    replyText(decideReply({ messages, tools: TOOLS })),
    `scripted-model: the tool returned: ${"x".repeat(300)}`,
  );
});

test("a message that asks for no single action on a named routine is answered with the words the model understands", () => {
  const wake = `Schedule wake-up: ${JSON.stringify({ id: "sch_1", instruction: "test fixture routine; reply ok" })}`;
  for (const content of ["hello", "create a routine", "test-hourly", "create test-a and delete test-b", wake]) {
    const text = replyText(decideReply({ messages: [userMessage(content)], tools: TOOLS }));
    assert.match(text, /I understand "create" or "delete"/);
  }
});

/** The completion the orchestrator's own client assembles from the model's stream. */
async function streamedCompletion(content: string): Promise<{ deltas: string; completion: Completion }> {
  const request = {
    model: "local/test-scripted",
    messages: [{ role: "user" as const, content }],
    temperature: 0,
    max_tokens: 1000,
    tools: TOOLS,
  };
  let deltas = "";
  for await (const [kind, value] of streamCompletion(request, { apiKey: "", baseURL: model.url })) {
    if (kind === "delta") {
      deltas += value;
    } else if (kind === "done") {
      return { deltas, completion: value };
    }
  }
  return assert.fail("the stream ended without a completion");
}

test("the orchestrator's client reads a streamed tool call with its usage", async () => {
  const { completion } = await streamedCompletion(CREATE);
  const [call] = completion.payload.tool_calls ?? [];
  assert.equal(call?.function.name, "routines_create_cron");
  assert.equal(JSON.parse(call?.function.arguments ?? "").description, "test-hourly");
  assert.equal(completion.metadata.finish_reason, "tool_calls");
  assert.ok(completion.metadata.usage.input_tokens > 0);
  assert.ok(completion.metadata.usage.output_tokens > 0);
});

test("the orchestrator's client reads streamed text", async () => {
  const { deltas, completion } = await streamedCompletion("hello");
  assert.match(deltas, /^scripted-model: I understand/);
  assert.equal(completion.payload.content, deltas);
  assert.equal(completion.metadata.finish_reason, "stop");
});

/** What a completion that does not stream answers. */
type AnsweredCompletion = {
  object: string;
  choices: Array<{ message: ChatMessage; finish_reason: string }>;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
};

async function postCompletion(body: string): Promise<Response> {
  return fetch(`${model.url}/chat/completions`, { method: "POST", body });
}

test("a request that does not stream is answered with one completion", async () => {
  const messages = [userMessage(DELETE)];
  const called: AnsweredCompletion = JSON.parse(
    await (await postCompletion(JSON.stringify({ messages, tools: TOOLS }))).text(),
  );
  assert.equal(called.object, "chat.completion");
  assert.equal(called.choices[0]?.finish_reason, "tool_calls");
  assert.equal(called.choices[0]?.message.content, null);
  assert.deepEqual(called.choices[0]?.message.tool_calls?.[0]?.function, { name: "routines_list", arguments: "{}" });
  assert.equal(called.usage.total_tokens, called.usage.prompt_tokens + called.usage.completion_tokens);

  const answered: AnsweredCompletion = JSON.parse(
    await (await postCompletion(JSON.stringify({ messages: [userMessage("hello")] }))).text(),
  );
  assert.equal(answered.choices[0]?.finish_reason, "stop");
  assert.match(answered.choices[0]?.message.content ?? "", /^scripted-model: /);
});

test("the server lists its model and refuses what is no completion request", async () => {
  const local = providerById("local");
  assert.ok(local);
  assert.deepEqual(await listProviderModels(local, { apiKey: "", baseURL: model.url }), ["test-scripted"]);
  for (const body of ["not json", "{}", "null"]) {
    assert.equal((await postCompletion(body)).status, 400);
  }
  assert.equal((await fetch(`${model.url}/other`)).status, 404);
});
