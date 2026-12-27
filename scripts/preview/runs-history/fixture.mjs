// What the scripted model's server, its seed and their tests agree on: where the model is, how long
// a slow reply takes, and each tester's bundle (docs/contributing/preview-runs-history.md).

export const RUNS_HISTORY_PORT = 8086;

/** The model API's base URL on the fixture's own Compose network; `.invalid` resolves nowhere else. */
export const RUNS_HISTORY_URL = `http://test-runs.invalid:${RUNS_HISTORY_PORT}/v1`;

/** How long a slow reply keeps its run generating. */
export const SLOW_REPLY_MS = 20_000;

/** How often a waiting stream carries a comment. */
export const KEEP_ALIVE_MS = 5_000;

/** How long the seed waits for all the runs it starts. */
export const SEED_LIMIT_MS = 10 * 60_000;

/** The routine whose one run is each agent's oldest. */
export const ROUTINE = {
  description: "test-daily",
  instruction: "Write the routine result test-daily-result.",
};

/** The first message of each chat run, oldest first: `test-old-01` to `test-old-12`. */
export const CHAT_MESSAGES = Array.from(
  { length: 12 },
  (_, index) => `test-old-${String(index + 1).padStart(2, "0")}`,
);

/** A daily cron, in UTC, whose next wake-up is about 23 hours after `now`. */
export function dailyCronLongAfter(now) {
  const hourBefore = new Date(now.getTime() - 60 * 60_000);
  return `${hourBefore.getUTCMinutes()} ${hourBefore.getUTCHours()} * * *`;
}

function historyBundle(tester) {
  const name = `test-runs-${tester}`;
  return {
    /** The tester's model as its server lists it. */
    servedModel: name,
    /** The tester's model as an agent's config names it. */
    agentModel: `local/${name}`,
    guildName: name,
    agentName: name,
  };
}

/** One bundle for each tester. */
export const HISTORY_BUNDLES = ["dev", "lead", "emmanuel"].map(historyBundle);
