// The scripted model's decisions (docs/contributing/preview-runs-history.md): what it replies to a
// Chat Completions request, from the request alone. The wait before a slow reply is the server's.

/**
 * A decision: the reply's text, or the one tool call it makes, its text then empty, and whether it
 * comes after the slow wait. The call's arguments are JSON.
 *
 * @typedef {{ text: string, slow: boolean, call?: { name: string, arguments: string } }} Decision
 */

const SPEAKER = "scripted-model: ";
const HELP =
  'I understand a word that starts with test-, such as "test-a", ' +
  'and "slow" with such a word, such as "slow test-a".';

/** The native tool a failing read calls: it reads one note, and writes nothing. */
const READ_TOOL = "note_get";

/** What a failed tool call's result starts with (apps/orchestrator/src/toolbox/index.ts). */
const TOOL_ERROR = "ERROR: ";

/** The path of a note no agent can read: no organisation has this id. */
function missingNotePath(word) {
  return `org/org_test_missing/test-missing-${word}.md`;
}

/** The test word in the arguments of a call that reads a missing note. */
const MISSING_NOTE_WORD = /\/test-missing-(test-[a-z0-9-]*[a-z0-9])\.md"/;

/** What a routine run's user message starts with (apps/orchestrator/src/schedules/item.ts). */
const ROUTINE_WAKE = "Schedule wake-up: {";

/** A test word: not the end of a longer word, nor an agent's name after an @. */
const TEST_WORD = /(?<![\w@-])test-[a-z0-9-]*[a-z0-9]/;

/** The word `slow`, not a part of a longer or hyphenated one. */
const SLOW_WORD = /(?<![\w-])slow(?![\w-])/;

/** The word `fail`, not a part of a longer or hyphenated one. */
const FAIL_WORD = /(?<![\w-])fail(?![\w-])/;

/** A message's text; the text parts of one that carries parts. */
function messageText({ content }) {
  return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : (content ?? "");
}

/** The call of a missing note, or the text that says the request does not offer its tool. */
function decideFailingRead(word, tools) {
  if (!tools?.some((tool) => tool.function?.name === READ_TOOL)) {
    return { text: `${SPEAKER}this run does not offer the tool ${READ_TOOL}` };
  }
  return { text: "", call: { name: READ_TOOL, arguments: JSON.stringify({ path: missingNotePath(word) }) } };
}

/** The test word of the model's own read that a tool result answers; undefined when it answers none. */
function answeredReadWord(messages, result) {
  const call = messages
    .flatMap((message) => (message.role === "assistant" ? (message.tool_calls ?? []) : []))
    .find(({ id }) => id === result.tool_call_id);
  return call?.function.name === READ_TOOL ? MISSING_NOTE_WORD.exec(call.function.arguments)?.[1] : undefined;
}

/**
 * What to reply to a Chat Completions request.
 *
 * @returns {Decision}
 */
export function decideReply({ messages, tools }) {
  const last = messages.at(-1);
  const readWord = last?.role === "tool" ? answeredReadWord(messages, last) : undefined;
  if (readWord !== undefined) {
    const outcome = messageText(last).startsWith(TOOL_ERROR) ? "failed read" : "read";
    return { text: `${SPEAKER}${outcome} ${readWord}`, slow: false };
  }
  const text = last?.role === "user" ? messageText(last) : "";
  const word = TEST_WORD.exec(text)?.[0];
  if (word === undefined) {
    return { text: `${SPEAKER}${HELP}`, slow: false };
  }
  if (text.startsWith(ROUTINE_WAKE)) {
    return { text: `${SPEAKER}routine result ${word}`, slow: false };
  }
  if (FAIL_WORD.test(text)) {
    return { ...decideFailingRead(word, tools), slow: SLOW_WORD.test(text) };
  }
  if (SLOW_WORD.test(text)) {
    return { text: `${SPEAKER}finished ${word}`, slow: true };
  }
  return { text: `${SPEAKER}done ${word}`, slow: false };
}
