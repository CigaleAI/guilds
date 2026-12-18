import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createAgent, reconfigureAgent, type AgentRequest, type AgentServices } from "../../src/agents/service.js";
import { AgentValidationError } from "../../src/agents/validation.js";
import { operatorActor } from "../../src/artifacts/actors.js";
import type { GuildRow } from "../../src/db/guilds.js";
import type { Queryable } from "../../src/db/pg.js";
import { ModelNotConnectedError, type ModelCredentialsProvider } from "../../src/llm/credentials.js";
import { OPEN_POLICY } from "../../src/policy/index.js";
import { NotesStore } from "../../src/notes/store.js";
import { setInstanceKeys } from "../../src/instance/integrations.js";
import { clearInstanceKeys, storeKeys, tempDir } from "../helpers/env.js";
import { agentRow } from "../helpers/generation.js";

const MODEL = "openrouter/openai/gpt-5.6-luna";
/** A model of a provider the organisation has not connected. */
const UNCONNECTED_MODEL = "deepinfra/zai-org/GLM-5.3-Flash";
const IMAGE_MODEL = "openrouter/google/gemini-nano-banana-2.1";
const OPTIMIZED = { model: MODEL, browser: true, browser_optimized: true, browser_model: MODEL };

/** Thrown by the database: a save that reaches it got past every check before it. */
class ReachedDatabase extends Error {}

const CREDENTIALS: ModelCredentialsProvider = {
  async modelCredentials(_orgId, provider) {
    return provider === "openrouter" ? { apiKey: "test-key" } : null;
  },
};

function services(): AgentServices {
  const db = {
    query: async () => {
      throw new ReachedDatabase();
    },
  } as unknown as Queryable;
  return {
    db,
    notes: new NotesStore(tempDir("guilds-browser-config-"), tempDir("guilds-templates-")),
    artifacts: null,
    policy: OPEN_POLICY,
    modelCredentials: CREDENTIALS,
    generation: null,
  };
}

const GUILD = { id: "guild_1", org_id: "org_1", name: "research", org_slug: "acme", operators: [] } as unknown as GuildRow;
const OPERATOR = operatorActor({ orgId: "org_1", actorId: "user_1", actorName: "operator" });

function request(config: Record<string, unknown>): AgentRequest {
  return {
    name: "scout",
    focus: "",
    wakeTriggers: "",
    avatarShape: undefined,
    avatarColor: undefined,
    config,
    machineId: undefined,
  };
}

/** A patch that keeps the agent's tool-result turns: changing them asks the database for a guild admin. */
function patch(config: Record<string, unknown>) {
  return {
    config: { keep_tool_result_generations: agentRow().config.keep_tool_result_generations, ...config },
    machineId: undefined,
    name: undefined,
    focus: undefined,
    wakeTriggers: undefined,
    avatarShape: undefined,
    avatarColor: undefined,
  };
}

function systemOneOn(): void {
  setInstanceKeys(storeKeys({ "system-one": { api_key: "ts-key" } }));
}

const NEEDS_SYSTEM_ONE = /the agent-optimized browser needs the System One key under Platform keys/;

afterEach(() => {
  clearInstanceKeys();
});

test("creating an agent on the agent-optimized browser is refused while the System One key is off", async () => {
  clearInstanceKeys();
  await assert.rejects(createAgent(services(), GUILD, OPERATOR, request(OPTIMIZED)), (error: unknown) => {
    assert.ok(error instanceof AgentValidationError);
    assert.match(error.message, NEEDS_SYSTEM_ONE);
    return true;
  });
});

test("creating an agent on the agent-optimized browser is refused while its browser model's provider is not connected", async () => {
  systemOneOn();
  await assert.rejects(
    createAgent(services(), GUILD, OPERATOR, request({ ...OPTIMIZED, browser_model: UNCONNECTED_MODEL })),
    ModelNotConnectedError,
  );
});

test("creating an agent on the agent-optimized browser goes on once the key is on and its browser model connected", async () => {
  systemOneOn();
  await assert.rejects(createAgent(services(), GUILD, OPERATOR, request(OPTIMIZED)), ReachedDatabase);
});

test("creating an agent on the step-by-step browser needs no System One key", async () => {
  clearInstanceKeys();
  await assert.rejects(createAgent(services(), GUILD, OPERATOR, request({ model: MODEL, browser: true })), ReachedDatabase);
});

test("switching an agent to the agent-optimized browser is refused while the System One key is off", async () => {
  clearInstanceKeys();
  await assert.rejects(reconfigureAgent(services(), agentRow(), "user_1", patch(OPTIMIZED)), NEEDS_SYSTEM_ONE);
});

test("switching an agent to the agent-optimized browser is refused while its browser model's provider is not connected", async () => {
  systemOneOn();
  await assert.rejects(
    reconfigureAgent(services(), agentRow(), "user_1", patch({ ...OPTIMIZED, browser_model: UNCONNECTED_MODEL })),
    ModelNotConnectedError,
  );
});

test("switching an agent to the agent-optimized browser goes on once the key is on and its browser model connected", async () => {
  systemOneOn();
  await assert.rejects(reconfigureAgent(services(), agentRow(), "user_1", patch(OPTIMIZED)), ReachedDatabase);
});

test("an agent's image model is refused while its provider is not connected, on create and on a change", async () => {
  const unconnected: ModelCredentialsProvider = { modelCredentials: async (_orgId, provider) => (provider === "deepinfra" ? { apiKey: "k" } : null) };
  const withoutOpenRouter = { ...services(), modelCredentials: unconnected };
  const config = { model: UNCONNECTED_MODEL, image_model: IMAGE_MODEL };
  await assert.rejects(createAgent(withoutOpenRouter, GUILD, OPERATOR, request(config)), ModelNotConnectedError);
  const agent = agentRow({ config: { ...agentRow().config, model: UNCONNECTED_MODEL } });
  await assert.rejects(reconfigureAgent(withoutOpenRouter, agent, "user_1", patch(config)), ModelNotConnectedError);
});

test("an agent's video model is refused while its provider is not connected, and one it already holds stays", async () => {
  const unconnected: ModelCredentialsProvider = { modelCredentials: async (_orgId, provider) => (provider === "deepinfra" ? { apiKey: "k" } : null) };
  const withoutOpenRouter = { ...services(), modelCredentials: unconnected };
  const config = { model: UNCONNECTED_MODEL, video_model: "openrouter/google/veo-3.1" };
  await assert.rejects(createAgent(withoutOpenRouter, GUILD, OPERATOR, request(config)), ModelNotConnectedError);
  const agent = agentRow({ config: { ...agentRow().config, model: UNCONNECTED_MODEL } });
  await assert.rejects(reconfigureAgent(withoutOpenRouter, agent, "user_1", patch(config)), ModelNotConnectedError);
  const holding = agentRow({ config: { ...agent.config, video_model: config.video_model } });
  await assert.rejects(reconfigureAgent(withoutOpenRouter, holding, "user_1", patch({ ...config, temperature: 0.5 })), ReachedDatabase);
});

test("an agent's image model saves once its provider is connected, and an edit that leaves it alone saves whatever the provider has become", async () => {
  await assert.rejects(createAgent(services(), GUILD, OPERATOR, request({ model: MODEL, image_model: IMAGE_MODEL })), ReachedDatabase);
  await assert.rejects(reconfigureAgent(services(), agentRow(), "user_1", patch({ model: MODEL, image_model: IMAGE_MODEL })), ReachedDatabase);
  const unconnected: ModelCredentialsProvider = { modelCredentials: async (_orgId, provider) => (provider === "deepinfra" ? { apiKey: "k" } : null) };
  const agent = agentRow({ config: { ...agentRow().config, model: UNCONNECTED_MODEL, image_model: IMAGE_MODEL } });
  await assert.rejects(
    reconfigureAgent({ ...services(), modelCredentials: unconnected }, agent, "user_1", patch({ model: UNCONNECTED_MODEL, image_model: IMAGE_MODEL, temperature: 0.5 })),
    ReachedDatabase,
  );
});

/** An agent already on the agent-optimized browser. */
function optimizedAgent() {
  return agentRow({ config: { ...agentRow().config, ...OPTIMIZED } });
}

test("an edit that leaves the agent-optimized browser alone saves while the System One key is off", async () => {
  clearInstanceKeys();
  await assert.rejects(
    reconfigureAgent(services(), optimizedAgent(), "user_1", patch({ ...OPTIMIZED, temperature: 0.5 })),
    ReachedDatabase,
  );
  await assert.rejects(
    reconfigureAgent(services(), optimizedAgent(), "user_1", { ...patch(OPTIMIZED), name: "scout-2" }),
    ReachedDatabase,
  );
});

test("an edit that leaves the agent-optimized browser alone saves while its browser model's provider is not connected", async () => {
  systemOneOn();
  const agent = agentRow({ config: { ...agentRow().config, ...OPTIMIZED, browser_model: UNCONNECTED_MODEL } });
  await assert.rejects(
    reconfigureAgent(services(), agent, "user_1", patch({ ...OPTIMIZED, browser_model: UNCONNECTED_MODEL, temperature: 0.5 })),
    ReachedDatabase,
  );
});

test("changing the agent-optimized browser's model is refused while the System One key is off", async () => {
  clearInstanceKeys();
  await assert.rejects(
    reconfigureAgent(services(), optimizedAgent(), "user_1", patch({ ...OPTIMIZED, browser_model: "openrouter/openai/gpt-5.6-sol" })),
    NEEDS_SYSTEM_ONE,
  );
});
