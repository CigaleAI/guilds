// The scripted model's decisions (docs/contributing/preview-routines-chat.md): what it replies to a
// Chat Completions request, from the request alone. It keeps nothing between requests.

import { ROUTINE_INSTRUCTION } from "./fixture.mjs";

/**
 * A reply: text, or a call of one offered tool.
 *
 * @typedef {{ text: string } | { tool: string, arguments: Record<string, string> }} Reply
 */

const HOURLY = "0 * * * *";
const QUOTED_CHARACTERS = 300;
const HELP =
  'I understand "create" or "delete" with a routine name that starts with test-, ' +
  'such as "create test-hourly every hour UTC" or "delete test-hourly".';

function textReply(text) {
  return { text: `scripted-model: ${text}` };
}

/** A message's text; the text parts of one that carries parts. */
function messageText({ content }) {
  return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : (content ?? "");
}

/** The one action a user's message asks for and the routine it names; null when it asks for none, or both. */
function requestedAction(message) {
  const text = messageText(message);
  const actions = ["create", "delete"].filter((word) => new RegExp(`\\b${word}\\b`, "i").test(text));
  const name = /\btest-[a-z0-9-]+/.exec(text)?.[0];
  return actions.length === 1 && name ? { action: actions[0], name } : null;
}

/**
 * A call of the tool `name` with those of `values` its offered schema has; text when the tool is not
 * offered, or requires an argument `values` has not.
 */
function callOfferedTool(tools, name, values) {
  const offered = tools.find((tool) => tool.function.name === name);
  if (!offered) {
    return textReply(`the tool ${name} is not offered to me. ${HELP}`);
  }
  const { properties = {}, required = [] } = offered.function.parameters;
  const missing = required.filter((key) => !Object.hasOwn(values, key));
  if (missing.length) {
    return textReply(`${name} requires ${missing.join(", ")}, which I have no value for.`);
  }
  const known = Object.entries(values).filter(([key]) => Object.hasOwn(properties, key));
  return { tool: name, arguments: Object.fromEntries(known) };
}

/** The id of the first routine described as `name` in what `routines_list` returned: the line under its id is its description. */
function listedRoutineId(listed, name) {
  const lines = listed.split("\n");
  const row = lines.findIndex((line, index) => line.startsWith("sch_") && lines[index + 1] === name);
  return row === -1 ? null : lines[row].split(" ")[0];
}

function replyToToolResult(messages, tools) {
  const result = messages.at(-1);
  const call = messages
    .flatMap((message) => message.tool_calls ?? [])
    .findLast(({ id }) => id === result.tool_call_id);
  const asked = messages.findLast((message) => message.role === "user");
  const wanted = asked ? requestedAction(asked) : null;
  const text = messageText(result);
  if (call?.function.name !== "routines_list" || wanted?.action !== "delete") {
    return textReply(`the tool returned: ${text.slice(0, QUOTED_CHARACTERS)}`);
  }
  const id = listedRoutineId(text, wanted.name);
  return id === null
    ? textReply(`no routine is named ${wanted.name}. routines_list returned: ${text.slice(0, QUOTED_CHARACTERS)}`)
    : callOfferedTool(tools, "routines_delete", { schedule_id: id });
}

/**
 * The reply to a Chat Completions request.
 *
 * @returns {Reply}
 */
export function decideReply({ messages, tools = [] }) {
  const last = messages.at(-1);
  if (last?.role === "tool") {
    return replyToToolResult(messages, tools);
  }
  const wanted = last?.role === "user" ? requestedAction(last) : null;
  if (wanted === null) {
    return textReply(HELP);
  }
  if (wanted.action === "delete") {
    return callOfferedTool(tools, "routines_list", {});
  }
  // A routine has no name of its own: its description is what routines_list and the app show.
  return callOfferedTool(tools, "routines_create_cron", {
    cron: HOURLY,
    description: wanted.name,
    instruction: ROUTINE_INSTRUCTION,
  });
}
