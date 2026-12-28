// What the scripted model's server, its seed and their tests agree on: where the model is, what it
// writes in a routine, and each tester's bundle (docs/contributing/preview-routines-chat.md).

export const ROUTINES_CHAT_PORT = 8084;

/** The model API's base URL on the fixture's own Compose network; `.invalid` resolves nowhere else. */
export const ROUTINES_CHAT_URL = `http://test-chat.invalid:${ROUTINES_CHAT_PORT}/v1`;

/** The model as its server lists it. */
export const SCRIPTED_MODEL = "test-scripted";

/** The model as an agent's config names it. */
export const AGENT_MODEL = `local/${SCRIPTED_MODEL}`;

/** What a routine of the fixture asks its agent. It names no word the scripted model acts on. */
export const ROUTINE_INSTRUCTION = "test fixture routine; reply ok";

/** The tools the seed turns on for each bundle's agent. */
export const CHAT_TOOLS = ["routines_create_cron", "routines_list", "routines_delete"];

function chatBundle(tester) {
  return {
    tester,
    guildName: `test-chat-${tester}`,
    agentName: `test-chat-${tester}`,
    /** The description of the routine the agent has from the start. */
    keptRoutine: `test-keep-${tester}`,
  };
}

/** One bundle for each tester. */
export const CHAT_BUNDLES = ["dev", "lead", "emmanuel"].map(chatBundle);
