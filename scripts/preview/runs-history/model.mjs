// The scripted model's decisions (docs/contributing/preview-runs-history.md): what it replies to a
// Chat Completions request, from the request alone. The wait before a slow reply is the server's.

/**
 * A decision: the reply's text, and whether it comes after the slow wait.
 *
 * @typedef {{ text: string, slow: boolean }} Decision
 */

const SPEAKER = "scripted-model: ";
const HELP =
  'I understand a word that starts with test-, such as "test-a", ' +
  'and "slow" with such a word, such as "slow test-a".';

/** What a routine run's user message starts with (apps/orchestrator/src/schedules/item.ts). */
const ROUTINE_WAKE = "Schedule wake-up: {";

/** A test word: not the end of a longer word, nor an agent's name after an @. */
const TEST_WORD = /(?<![\w@-])test-[a-z0-9-]*[a-z0-9]/;

/** The word `slow`, not a part of a longer or hyphenated one. */
const SLOW_WORD = /(?<![\w-])slow(?![\w-])/;

/** A message's text; the text parts of one that carries parts. */
function messageText({ content }) {
  return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : (content ?? "");
}

/**
 * What to reply to a Chat Completions request.
 *
 * @returns {Decision}
 */
export function decideReply({ messages }) {
  const last = messages.at(-1);
  const text = last?.role === "user" ? messageText(last) : "";
  const word = TEST_WORD.exec(text)?.[0];
  if (word === undefined) {
    return { text: `${SPEAKER}${HELP}`, slow: false };
  }
  if (text.startsWith(ROUTINE_WAKE)) {
    return { text: `${SPEAKER}routine result ${word}`, slow: false };
  }
  if (SLOW_WORD.test(text)) {
    return { text: `${SPEAKER}finished ${word}`, slow: true };
  }
  return { text: `${SPEAKER}done ${word}`, slow: false };
}
