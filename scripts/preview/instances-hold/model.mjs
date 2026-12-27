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

/** The agent's name and the group chat's last messages, as the run's system prompt gives them. */
function readGroupState(messages) {
  const system = messageText(messages.find(({ role }) => role === "system") ?? {});
  const agentName = /^You are (\S+)\. Your id is /m.exec(system)?.[1];
  const state = /^State: (\{\n[\s\S]*?\n\})\n<\/state>/m.exec(system)?.[1];
  return { agentName, history: state ? JSON.parse(state).group.history : [] };
}

/**
 * The test words of the messages no earlier run of the agent read, in order. The request does not
 * say which messages are new, but each of the agent's posts names the words its run read, so a post
 * takes the first of each of those words before it. A message sent while a run worked stays unread
 * though that run's post comes after it.
 */
function unreadWords({ agentName, history }) {
  const unread = [];
  for (const { sentBy, content } of history) {
    const words = content.match(TEST_WORD) ?? [];
    if (!content.startsWith(SPEAKER)) {
      unread.push(...words);
    } else if (sentBy === agentName && content.startsWith(READ)) {
      for (const word of words.filter((read) => unread.includes(read))) {
        unread.splice(unread.indexOf(word), 1);
      }
    }
  }
  return unread;
}

function replyToGroupWake(messages, tools) {
  if (!tools.some((tool) => tool.function.name === "group_post")) {
    return textReply("the tool group_post is not offered to me.");
  }
  const words = unreadWords(readGroupState(messages));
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
