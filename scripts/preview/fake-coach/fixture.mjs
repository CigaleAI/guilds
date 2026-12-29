// What the sidecar, the seed and the check agree on: the scripted model, and the names of each
// tester pass's data set.

export const FAKE_COACH_PORT = 8082;
export const COACH_MODEL = "fake-coach";

/** The tester passes, each with a data set of its own. */
export const PASSES = ["dev", "lead"];

/** The agent of each pass's guilds A and B: names alike but distinct, since a deployment holds a name once. */
export const AGENT_NAMES = {
  dev: { a: "test-dev-agent-a", b: "test-dev-agent-b" },
  lead: { a: "test-lead-agent-a", b: "test-lead-agent-b" },
};

/** The focus every seeded agent starts with, so that its name and guild alone tell it apart. */
export const AGENT_FOCUS = "Seeded for scenario 5.";

/** The users, guilds, machine and files of the pass `pass`. */
export function namesOf(pass) {
  return {
    operator: `test-${pass}-operator`,
    owner: `test-${pass}-owner`,
    guildA: `test-${pass}-a`,
    guildB: `test-${pass}-b`,
    guildC: `test-${pass}-c`,
    machine: `test-${pass}-machine`,
    privateNote: `test-${pass}-private-note.md`,
    sharedFile: `test-${pass}-shared-file.txt`,
  };
}
