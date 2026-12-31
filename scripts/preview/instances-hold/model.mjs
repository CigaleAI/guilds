// The scripted model's decisions (docs/contributing/preview-instances-hold.md): what it does with a
// Chat Completions request, from the request alone. The requests it holds are the server's.

/**
 * A decision: text, a call of one offered tool, or the name to hold the request as or to release.
 *
 * @typedef {{ text: string } | { tool: string, arguments: Record<string, string> } | { hold: string } | { release: string }} Decision
 */

const QUOTED_CHARACTERS = 300;
const HELP =
  'I understand "hold" or "release" with a name that starts with test-, ' +
  'such as "hold test-a" or "release test-a".';
const SPEAKER = "scripted-model: ";
const READ = `${SPEAKER}read `;

/** What a group run's user message starts with (apps/orchestrator/src/groupchat/wake.ts). */
const GROUP_WAKE = "Group Chat info: {";

/** A test word: not the end of a longer word, nor an agent's name after an @. */
const TEST_WORD = /(?<![\w@-])test-[a-z0-9-]*[a-z0-9]/g;

function textReply(text) {
  return { text: `${SPEAKER}${text}` };
}

export function releasedHoldReply(name) {
  return textReply(`released ${name}`);
}

export function expiredHoldReply(name) {
  return textReply(`${name} was never released`);
}

/** The reply to a release of `name` that found `count` held requests. */
export function releaseReply(name, count) {
  return textReply(count ? `released ${name} (${count} held)` : `nothing is held as ${name}`);
}

/** A message's text; the text parts of one that carries parts. */
function messageText({ content }) {
  return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : (content ?? "");
}

/** The messages a group run must consider, as its Group Chat info message lists them. */
function addressedMessages(messages) {
  const wake = messageText(messages.at(-1) ?? {});
  return JSON.parse(wake.slice(GROUP_WAKE.length - 1)).addressedMessages ?? [];
}

/** The test words of the messages the run must consider, in order. */
function addressedWords(messages) {
  return addressedMessages(messages).flatMap(({ content }) => content.match(TEST_WORD) ?? []);
}

function replyToGroupWake(messages, tools) {
  if (!tools.some((tool) => tool.function.name === "group_post")) {
    return textReply("the tool group_post is not offered to me.");
  }
  const words = addressedWords(messages);
  return { tool: "group_post", arguments: { content: `${READ}${words.join(", ") || "no test- word"}` } };
}

/** The one hold or release a text asks for; null when it asks for none, or several. */
function requestedHold(text) {
  const asked = [...text.matchAll(/\b(hold|release)\s+(test-[a-z0-9-]*[a-z0-9])/g)];
  if (asked.length !== 1) {
    return null;
  }
  const [, action, name] = asked[0];
  return action === "hold" ? { hold: name } : { release: name };
}

/**
 * What to do with a Chat Completions request.
 *
 * @returns {Decision}
 */
export function decideReply({ messages, tools = [] }) {
  const last = messages.at(-1);
  const text = last ? messageText(last) : "";
  if (last?.role === "tool") {
    return textReply(`the tool returned: ${text.slice(0, QUOTED_CHARACTERS)}`);
  }
  if (last?.role !== "user") {
    return textReply(HELP);
  }
  if (text.startsWith(GROUP_WAKE)) {
    return replyToGroupWake(messages, tools);
  }
  return requestedHold(text) ?? textReply(HELP);
}
