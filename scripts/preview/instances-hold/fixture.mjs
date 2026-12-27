// What the scripted model's server, its seed and their tests agree on: where the model is, how long
// it holds a request, and each tester's bundle (docs/contributing/preview-instances-hold.md).

export const INSTANCES_HOLD_PORT = 8085;

/** The model API's base URL on the fixture's own Compose network; `.invalid` resolves nowhere else. */
export const INSTANCES_HOLD_URL = `http://test-hold.invalid:${INSTANCES_HOLD_PORT}/v1`;

/** How long a request is held when nobody releases it. */
export const HOLD_LIMIT_MS = 15 * 60_000;

/** How often a held stream carries a comment. Node's fetch ends a response silent for five minutes. */
export const KEEP_ALIVE_MS = 15_000;

function holdBundle(tester) {
  const servedModel = `test-hold-${tester}`;
  return {
    tester,
    /** The tester's model as its server lists it. */
    servedModel,
    /** The tester's model as an agent's config names it. */
    agentModel: `local/${servedModel}`,
    guildName: `test-inst-${tester}`,
    /** The agent with two instances. */
    heldAgent: `test-inst-${tester}`,
    /** The agent whose chat releases what the other one's runs wait for. */
    releasingAgent: `test-free-${tester}`,
  };
}

/** One bundle for each tester. */
export const HOLD_BUNDLES = ["dev", "lead", "emmanuel"].map(holdBundle);
