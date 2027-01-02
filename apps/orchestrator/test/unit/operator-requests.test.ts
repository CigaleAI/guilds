import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { GuildOperatorRow } from "../../src/db/guilds.js";
import { addressedAgentIds } from "../../src/groupchat/recipients.js";
import { groupChatUserMessage } from "../../src/groupchat/wake.js";
import { STATE_INTRO } from "../../src/prompts/index.js";
import { askedResult, requestRecipient, RequestError } from "../../src/requests/index.js";
import { collectRunState } from "../../src/state/index.js";
import { REQUEST_RULE } from "../../src/toolbox/group.js";
import { invokeTool, REGISTRY } from "../../src/toolbox/index.js";
import type { RunQuestion } from "../../src/toolbox/types.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { groupMessageRow } from "../helpers/group-chat.js";
import { toolFixture } from "../helpers/toolbox.js";

const OPERATORS: GuildOperatorRow[] = [
  { user_id: "user_ada", name: "ada", role: "admin" },
  { user_id: "user_bo", name: "bo", role: "operator" },
];

/** A `group_post` call of run r_1 with these arguments, run against `asked`, the questions it sends. */
async function post(args: object, asked: RunQuestion[] | null): Promise<string> {
  const ctx = toolFixture({
    run_id: "r_1",
    agent_id: "a_1",
    guild_id: "guild_1",
    agent_name: "scout",
    sandbox: null,
    secrets: {},
    group_chat: { postFromRun: async () => "posted id=1 seq=1" },
    requests:
      asked === null
        ? null
        : {
            async askFromRun(question) {
              asked.push(question);
              return "posted id=2 seq=2 request_id=req_1";
            },
          },
  });
  const call = { id: "call_7", type: "function" as const, function: { name: "group_post", arguments: JSON.stringify(args) } };
  const [payload] = await invokeTool(ctx.services, ctx.run, ctx.hooks, call);
  return String(payload.content);
}

test("group_post with request_answer_from asks the operator once, under its tool call's id", async () => {
  const asked: RunQuestion[] = [];
  assert.equal(await post({ content: "Which region?", request_answer_from: "ada" }, asked), "posted id=2 seq=2 request_id=req_1");
  assert.deepEqual(asked, [
    { runId: "r_1", agentId: "a_1", guildId: "guild_1", agentName: "scout", content: "Which region?", recipient: "ada", toolCallId: "call_7" },
  ]);
  assert.equal(await post({ content: "Which tier?", request_answer_from: "ada", objective_id: "obj_1" }, asked), "posted id=2 seq=2 request_id=req_1");
  assert.equal(asked.pop()?.objectiveId, "obj_1", "a question keeps the objective it is asked for");
  assert.equal(await post({ content: "status" }, asked), "posted id=1 seq=1", "an ordinary post asks nothing");
  assert.equal(await post({ content: "status", request_answer_from: null }, asked), "posted id=1 seq=1");
  assert.equal(asked.length, 1);
  assert.equal(await post({ content: "Which region?", request_answer_from: "ada" }, null), "ERROR: operator requests are not available");
});

test("the request rule reads the same in the tool's description and the agent's guidelines", () => {
  const flat = (text: string) => text.replace(/\s+/g, " ");
  const guidelines = flat(readFileSync(path.join(templatesRoot(), "system.md"), "utf8").replaceAll(/<\/?tool>/g, ""));
  assert.ok(guidelines.includes(REQUEST_RULE));
  const tool = REGISTRY.group_post!;
  assert.ok(tool.description.includes(REQUEST_RULE));
  assert.match(tool.description, /public to everyone who can read the guild chat/);
  assert.doesNotMatch(guidelines, /@operator-name|@user to reach/);
  const parameters = tool.schema.function.parameters as { required: string[]; properties: Record<string, object> };
  assert.deepEqual(parameters.required, ["content"]);
  assert.ok("request_answer_from" in parameters.properties);
});

test("a request names one operator; anything else is refused with the operators it can go to", () => {
  const agents = new Set(["scout"]);
  assert.equal(requestRecipient("bo", OPERATORS, agents).user_id, "user_bo");
  assert.equal(requestRecipient(" @ada ", OPERATORS, agents).user_id, "user_ada");
  for (const [name, why] of [
    ["user", /one operator, not to every operator/],
    ["scout", /scout is an agent/],
    ["cy", /cy is not an operator of this guild/],
    ["", /\(empty\) is not an operator/],
  ] as const) {
    assert.throws(
      () => requestRecipient(name, OPERATORS, agents),
      (error: Error) => error instanceof RequestError && why.test(error.message) && /Operators of this guild: ada, bo\./.test(error.message),
    );
  }
  assert.throws(() => requestRecipient("ada", [], agents), /This guild has no operator\./);
  assert.equal(askedResult({ id: "req_1", question_message_id: 40, question_seq: 12 }), "posted id=40 seq=12 request_id=req_1");
});

test("an answer reaches the asker with its question, each marked with the request's id", () => {
  const question = groupMessageRow(4, {
    author_type: "agent",
    author_name: "scout",
    author_agent_id: "a_1",
    content: "Which region? @writer",
    request_id: "req_1",
  });
  const answer = groupMessageRow(9, {
    author_name: "ada",
    author_user_id: "user_ada",
    content: "EU, ask @writer",
    reply_to_seq: 4,
    tagged_agent_ids: ["a_1"],
    answer_to_request_id: "req_1",
  });
  const members = new Set(["a_1", "a_2"]);
  const bySeq = new Map([[4, question], [9, answer]]);
  assert.deepEqual(addressedAgentIds(question, bySeq, members), [], "a request wakes no agent");
  assert.deepEqual(addressedAgentIds(answer, bySeq, members), ["a_1"], "its answer wakes the asker alone");

  const [payload] = groupChatUserMessage({ rows: [question, answer], viewerId: "a_1", addressedSeqs: [9], wakeSeq: 9 });
  const info = JSON.parse(String(payload.content).slice("Group Chat info: ".length)) as Record<string, unknown>;
  assert.deepEqual(info.addressedMessages, [
    { seq: 9, sentBy: "ada", content: "EU, ask @writer", tagged: [], replyToSeq: 4, answerToRequestId: "req_1" },
  ]);
  assert.deepEqual(info.replyParents, [
    { seq: 4, sentBy: "scout", content: "Which region? @writer", tagged: [], requestId: "req_1" },
  ]);
  assert.equal(info.youWereTagged, true);
});

test("State lists the agent's open requests, and has no entry when it has none", () => {
  const base = { members: [], historyRows: [] };
  assert.equal("requests" in collectRunState(null, "org", "guild", "scout", base).group, false);
  const state = collectRunState(null, "org", "guild", "scout", {
    ...base,
    requests: [{ id: "req_1", recipient_name: "ada", question: "Which region?", question_seq: 4, created_at: "2026-01-01T00:00:00.000Z" }],
  });
  assert.deepEqual(state.group.requests, [
    { id: "req_1", askedOf: "ada", seq: 4, askedAt: "2026-01-01T00:00:00.000Z", content: "Which region?" },
  ]);
  assert.match(STATE_INTRO, /`group\.requests`, when present, lists the questions you asked an operator that are still open/);
});
