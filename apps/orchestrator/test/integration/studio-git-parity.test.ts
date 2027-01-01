import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { Type, type Static } from "typebox";
import { writeBinding } from "../../src/access/bindings.js";
import { addAgent } from "../../src/agents/service.js";
import { buildApp } from "../../src/app.js";
import { operatorActor } from "../../src/artifacts/actors.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { NO_HIDDEN_GUILDS, type HiddenGuilds } from "../../src/artifacts/types.js";
import {
  agentRepositoriesProblem,
  codingRepositoriesDatabase,
  loadAgentRepositories,
  type AgentRepositoriesError,
} from "../../src/coding/agent-repositories.js";
import { encryptPayload } from "../../src/credentials/crypto.js";
import { getAgent, setAgentRepositories } from "../../src/db/agents.js";
import type { Database } from "../../src/db/client.js";
import { deleteGuildRepository, insertGuild, insertGuildRepository, type NewGuildRepository } from "../../src/db/guilds.js";
import { connectMcp, storeMcpToolListing } from "../../src/db/mcp.js";
import type { AgentConfig, MessagePayload } from "../../src/db/schema/index.js";
import { getStudioSession } from "../../src/db/studio.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { GITHUB_SERVER_ID } from "../../src/instance/integrations.js";
import { userActor } from "../../src/lib/change-actor.js";
import { assertMatches } from "../../src/lib/decode.js";
import { newId } from "../../src/lib/ids.js";
import { JsonValueSchema } from "../../src/lib/json.js";
import type { FunctionTool } from "../../src/lib/tool-schema.js";
import { installTokenCounter } from "../../src/llm/tokens.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { REPOSITORIES_INTRO } from "../../src/prompts/index.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { StudioService } from "../../src/studio/index.js";
import { inspectAgent } from "../../src/studio/inspector.js";
import { studioGetAgentContext } from "../../src/studio/prompt-tools.js";
import type { StudioToolCall } from "../../src/studio/tools.js";
import { systemActor } from "../helpers/agents.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { agentConfig, parsedState } from "../helpers/generation.js";
import { ExportSandboxes } from "../helpers/live.js";
import { codeDefaultMachine } from "../helpers/machines.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { RecordingTokenCounter } from "../helpers/tokens.js";
import { userRow } from "../helpers/users.js";

const HEADERS = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const GUILD_ID = "guild_parity";
const PULL_REQUEST_TOOL = "github_create_pull_request";
const GIT_TAG =
  /<pull_request_tool\/>|<capability name="(repositories|no_repositories|harness_repositories|script_repositories|read_only_repositories|writable_repositories|pull_request_tool|no_pull_request_tool)"/;

/** What the Guidelines tell a subscription agent whose turn starts in its home. */
const HOME_START = "Your turn\n  starts in it.";

const ContextWithPrompt = Type.Object({ effective_prompt: Type.Object({ content: Type.String() }) });

const InspectedAgent = Type.Object({
  effective_prompt: Type.Object({ content: Type.String() }),
  state: Type.Object({ content: Type.Object({ repositories: Type.Optional(JsonValueSchema) }) }),
});
type InspectedAgent = Static<typeof InspectedAgent>;

function mismatch(problem: string): Error {
  return new assert.AssertionError({ message: problem });
}

type ParityCase = {
  name: string;
  agentId: string;
  config: Partial<AgentConfig>;
  /** Whether the agent is offered the GitHub login's pull request tool. */
  pullRequestTool: boolean;
  /** What the repository section says of the agent. */
  says: string[];
  omits: string[];
};

const KEY: Partial<AgentConfig> = { model: TEST_MODEL, browser: false };
const SUBSCRIPTION: Partial<AgentConfig> = { model: null, harness: "claude-code", browser: false };

const CASES: ParityCase[] = [
  {
    name: "a key agent with a writable repository and a pull request tool",
    agentId: "a_key",
    config: { ...KEY, repositories: ["shop"] },
    pullRequestTool: true,
    says: [`You can open a pull request with \`${PULL_REQUEST_TOOL}\``, "You have no shell"],
    omits: ["is one you only read", "You have no tool that opens a pull request"],
  },
  {
    name: "a subscription agent with a writable repository and no pull request tool",
    agentId: "a_subscription",
    config: { ...SUBSCRIPTION, repositories: ["shop"] },
    pullRequestTool: false,
    says: ["You have no tool that opens a pull request", "starts in the working tree"],
    omits: [PULL_REQUEST_TOOL, "You have no shell"],
  },
  {
    name: "a subscription agent with a writable repository and a pull request tool its harness prefixes",
    agentId: "a_prefixed",
    config: { ...SUBSCRIPTION, repositories: ["shop"] },
    pullRequestTool: true,
    says: [`You can open a pull request with \`mcp__guilds__${PULL_REQUEST_TOOL}\``],
    omits: ["You have no tool that opens a pull request"],
  },
  {
    name: "an agent with a read-only and a writable repository",
    agentId: "a_mixed",
    config: { ...KEY, repositories: ["infra", "shop"], read_only_repositories: ["infra"] },
    pullRequestTool: true,
    says: ["is one you only read", "In writable repositories you can create branches", PULL_REQUEST_TOOL],
    omits: [],
  },
  {
    name: "an agent without repositories",
    agentId: "a_none",
    config: SUBSCRIPTION,
    pullRequestTool: true,
    says: [],
    omits: [],
  },
  {
    name: "an agent that only reads its repository",
    agentId: "a_reader",
    config: { ...KEY, repositories: ["shop"], read_only_repositories: ["shop"] },
    pullRequestTool: true,
    says: ["is one you only read"],
    omits: ["credential helper", "create branches", "pull request"],
  },
];

/** What each agent that picks a repository it can no longer use picks. */
const GONE_PICKS = { a_partial: ["shop", "gone"], a_unusable: ["gone"] };

/** A repository of the guild that is cloned without a credential. */
function publicRepository(name: string): NewGuildRepository {
  return {
    id: newId("repo"),
    guildId: GUILD_ID,
    name,
    url: `https://git.example.com/team/${name}.git`,
    defaultBranch: "main",
    provider: null,
    connectionId: null,
    secretId: null,
    username: null,
    remoteId: null,
  };
}

/** A counter that keeps the messages it counts. */
class PromptRecordingTokenCounter extends RecordingTokenCounter {
  readonly counted: MessagePayload[] = [];

  override async count(messages: readonly MessagePayload[], tools: readonly FunctionTool[] | null | undefined, signal?: AbortSignal): Promise<number> {
    this.counted.push(...messages);
    return super.count(messages, tools, signal);
  }
}

type Fixture = { database: Database; app: FastifyInstance; loop: GenerationLoop; studio: StudioService; sessionId: string };

const dbName = uniqueDbName("agent_platform_studio_git_parity");
const counter = new PromptRecordingTokenCounter();
let replacedCounter: ReturnType<typeof installTokenCounter>;
let opened: Fixture | null = null;

function fixture(): Fixture {
  assert.ok(opened, "the fixture is open");
  return opened;
}

before(async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  replacedCounter = installTokenCounter(counter);
  const database = await connect(await createIsolatedDatabase(dbName));
  const db = database.pool;
  const notes = new NotesStore(tempDir("guilds-studio-parity-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  await connectModelProvider(db, "org_home", "deepinfra");
  const artifacts = artifactStore(db, notes.templates);
  const scripts = agentScripts(db);
  const schedules = agentSchedules(db);
  const workspaceRoot = tempDir("guilds-studio-parity-workspaces-");
  const { database: mcpDb } = mcpPool(db);
  const loop = generationLoop(db, {
    notes,
    workspaceRoot,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: new ExportSandboxes(workspaceRoot),
    artifacts,
    // The stored catalog answers for the GitHub login; nothing is called.
    mcp: {
      database: mcpDb,
      call: async () => assert.fail("no connector is called"),
      syncTools: (connection) => mcpDb.listMcpTools(connection.id),
      state: async () => ({}),
    },
  });
  const studio = new StudioService({ db, artifacts, scripts, schedules, notesSystemPath: notes.systemPath() });
  const app = await buildApp(database, { db, notes, artifacts, scripts, schedules, studio, generation: loop });

  const now = new Date();
  await insertGuild(db, { guildId: GUILD_ID, name: "parity", orgId: "org_home", about: "" }, now);
  const [ciphertext, nonce] = encryptPayload({ installation_id: 77, account: "acme" });
  const login = await connectMcp(
    db,
    {
      connectionId: newId("conn"),
      bindingId: newId("bind"),
      serverId: GITHUB_SERVER_ID,
      ownerScope: "guild",
      ownerId: GUILD_ID,
      ciphertext,
      nonce,
      status: "connected",
      accountHint: "acme",
      settings: { repositories: [{ name: "shop", url: "https://github.com/acme/shop", default_branch: "trunk", remote_id: 101 }] },
    },
    now,
  );
  await storeMcpToolListing(
    db,
    login.id,
    { tools: [{ remote_name: "create_pull_request", namespaced_name: PULL_REQUEST_TOOL, description: "Open a pull request", input_schema: { type: "object" } }], startOff: null },
    now,
  );
  await insertGuildRepository(db, publicRepository("infra"), now);
  const machineId = await codeDefaultMachine(app, HEADERS);
  await db.query("UPDATE machines SET harnesses = $2 WHERE id = $1", [machineId, ["claude-code"]]);
  const unpicked = Object.keys(GONE_PICKS).map((agentId) => ({ agentId, config: KEY, pullRequestTool: true }));
  for (const { agentId, config, pullRequestTool } of [...CASES, ...unpicked]) {
    await addAgent(
      { db, notes, artifacts },
      { agent: { agentId, guildId: GUILD_ID, name: agentId.replace("a_", ""), config: agentConfig(config) }, prompt: "Keep the project healthy.\n", placement: { machineId } },
      systemActor("org_home", { guildId: GUILD_ID, agentId }),
      now,
    );
    await writeBinding(
      db,
      { bindingId: newId("bind"), catalogKind: "mcp_tool", catalogId: PULL_REQUEST_TOOL, scope: "agent", scopeId: agentId, enabled: pullRequestTool, connectionId: null },
      now,
      userActor({ id: "user_operator", name: "operator" }),
    );
  }
  // An agent cannot be created with a pick it cannot use.
  for (const [agentId, repositories] of Object.entries(GONE_PICKS)) {
    await setAgentRepositories(db, agentId, { repositories, read_only_repositories: [] }, now);
  }
  const created = await app.inject({
    method: "POST",
    url: "/api/studio/sessions",
    headers: HEADERS,
    payload: { mode: "optimize", source_guild_id: GUILD_ID, coach_config: { model: TEST_MODEL, temperature: 0.2 } },
  });
  assert.equal(created.statusCode, 200, created.body);
  opened = { database, app, loop, studio, sessionId: String(created.json().id) };
});

after(async () => {
  if (opened) {
    await opened.loop.close();
    await opened.app.close();
    await opened.database.close();
  }
  installTokenCounter(replacedCounter);
  await counter.close();
  await dropIsolatedDatabase(dbName);
});

/** The repository section of a prompt's Guidelines; null when it has none. */
function repositorySection(prompt: string): string | null {
  return /You work in the git repositories[\s\S]*?contributor guide sets code conventions\n {2}only\./.exec(prompt)?.[0] ?? null;
}

async function toolCall(hidden: HiddenGuilds): Promise<StudioToolCall> {
  const { database, sessionId } = fixture();
  const session = await getStudioSession(database.pool, sessionId);
  assert.ok(session);
  return { session, user: userRow({ id: "user_operator", name: "operator" }), orgId: "org_home", sourceGuildId: GUILD_ID, hidden, generation: 1 };
}

/** The effective prompt studio_get_agent_context gives an operator the `hidden` guilds are hidden from. */
async function contextPrompt(agentId: string, hidden: HiddenGuilds): Promise<string> {
  const { studio } = fixture();
  const context = await studioGetAgentContext.handler(studio.deps, await toolCall(hidden), { agent_id: agentId, sections: ["effective_prompt"] });
  assertMatches(ContextWithPrompt, context, mismatch);
  return context.effective_prompt.content;
}

/** The system prompt a draft's preflight counts. */
async function preflightPrompt(agentId: string): Promise<string> {
  const { studio, database } = fixture();
  const draft = await studio.deps.drafts.createFromTool(database.pool, await toolCall(NO_HIDDEN_GUILDS), {
    agent_id: agentId,
    proposed_content: "Keep the project healthy, and say what changed.\n",
    rationale: "The Prompt does not ask for a report.",
    evidence_refs: [],
  });
  counter.counted.length = 0;
  await studio.deps.drafts.preflight(studio.deps, draft.draft_id);
  const counted = counter.counted.find((message) => message.role === "system");
  return String(counted?.content ?? "");
}

/** What Studio shows of an agent: its effective prompt on each surface, and the inspector's State. */
type StudioView = { prompts: Record<"inspector" | "studio_get_agent_context" | "preflight", string>; state: InspectedAgent["state"]["content"] };

async function studioView(agentId: string): Promise<StudioView> {
  const { app, sessionId } = fixture();
  const response = await app.inject({ method: "GET", url: `/api/studio/sessions/${sessionId}/agents/${agentId}`, headers: HEADERS });
  assert.equal(response.statusCode, 200, response.body);
  const inspected: unknown = response.json();
  assertMatches(InspectedAgent, inspected, mismatch);
  return {
    prompts: {
      inspector: inspected.effective_prompt.content,
      studio_get_agent_context: await contextPrompt(agentId, NO_HIDDEN_GUILDS),
      preflight: await preflightPrompt(agentId),
    },
    state: inspected.state.content,
  };
}

/** Asserts that every Studio surface shows the repository parts and State of the agent's run, and returns the run's system prompt. */
async function assertStudioMatchesRun(agentId: string, works: boolean): Promise<string> {
  const { system } = await fixture().loop.preparation.prepare(agentId, null);
  const { prompts, state } = await studioView(agentId);
  const section = repositorySection(system);
  const { repositories } = parsedState(system);
  assert.equal(section !== null, works);
  assert.equal(system.includes(REPOSITORIES_INTRO), works);
  assert.deepEqual(state.repositories, repositories);
  for (const [surface, prompt] of Object.entries(prompts)) {
    assert.equal(repositorySection(prompt), section, surface);
    assert.doesNotMatch(prompt, GIT_TAG, surface);
    assert.deepEqual(parsedState(prompt).repositories, repositories, surface);
    assert.equal(prompt.includes(REPOSITORIES_INTRO), works, surface);
    assert.equal(prompt.includes(HOME_START), system.includes(HOME_START), surface);
    assert.ok(prompt.includes('<capability name="scripts">'), `${surface}: other capability parts stay as the template has them`);
    if (!works) {
      assert.ok(!prompt.includes("credential helper") && !prompt.includes("State `repositories`"), surface);
    }
  }
  return system;
}

/** What stops the agent's run on its repositories; null when nothing does. */
async function runProblem(agentId: string): Promise<AgentRepositoriesError | null> {
  const db = fixture().database.pool;
  const agent = await getAgent(db, agentId);
  assert.ok(agent);
  return agentRepositoriesProblem(await loadAgentRepositories(codingRepositoriesDatabase(db), agent));
}

/** Asserts that the agent's run would not start, and that no Studio surface shows anything of its repositories. */
async function assertStudioShowsNoRepositories(agentId: string): Promise<void> {
  assert.equal((await runProblem(agentId))?.code, "coding.repositories_gone");
  const { prompts, state } = await studioView(agentId);
  assert.ok(!("repositories" in state));
  for (const [surface, prompt] of Object.entries(prompts)) {
    assert.equal(repositorySection(prompt), null, surface);
    assert.doesNotMatch(prompt, GIT_TAG, surface);
    assert.ok(!("repositories" in parsedState(prompt)), surface);
    for (const text of [REPOSITORIES_INTRO, "credential helper", "/repos/", "State `repositories`", HOME_START]) {
      assert.ok(!prompt.includes(text), `${surface}, unexpected: ${text}`);
    }
    assert.doesNotMatch(prompt, /\b(shop|gone)\b/, surface);
    assert.ok(prompt.includes('<capability name="scripts">'), surface);
    assert.ok(prompt.includes('<capability name="harness">'), surface);
  }
}

for (const { name, agentId, config, says, omits } of CASES) {
  test(`Studio shows the repository parts and State a run gets: ${name}`, { timeout: 60_000 }, async () => {
    const section = repositorySection(await assertStudioMatchesRun(agentId, (config.repositories?.length ?? 0) > 0));
    says.forEach((text) => assert.ok(section?.includes(text), `the run says: ${text}`));
    omits.forEach((text) => assert.ok(!section?.includes(text), `the run does not say: ${text}`));
  });
}

test("Studio shows no repositories of an agent that picks one it can no longer use beside one it can, until it is unpicked", { timeout: 60_000 }, async () => {
  const db = fixture().database.pool;
  await assertStudioShowsNoRepositories("a_partial");
  await setAgentRepositories(db, "a_partial", { repositories: ["shop"], read_only_repositories: [] }, new Date());
  try {
    assert.equal(await runProblem("a_partial"), null);
    await assertStudioMatchesRun("a_partial", true);
  } finally {
    await setAgentRepositories(db, "a_partial", { repositories: GONE_PICKS.a_partial, read_only_repositories: [] }, new Date());
  }
});

test("Studio shows no repositories of an agent that can use none of its picks, until the guild has them", { timeout: 60_000 }, async () => {
  const db = fixture().database.pool;
  await assertStudioShowsNoRepositories("a_unusable");
  const repository = await insertGuildRepository(db, publicRepository("gone"), new Date());
  try {
    assert.equal(await runProblem("a_unusable"), null);
    await assertStudioMatchesRun("a_unusable", true);
  } finally {
    await deleteGuildRepository(db, GUILD_ID, repository.id);
  }
});

for (const agentId of ["a_mixed", "a_none"]) {
  test(`Studio tells a viewer who cannot see the agent or its guild nothing of the repositories of ${agentId}, nor whether it has some`, { timeout: 60_000 }, async () => {
    const { studio, database } = fixture();
    const agent = await getAgent(database.pool, agentId);
    assert.ok(agent);
    for (const hidden of [{ guildIds: [GUILD_ID], agentIds: [] }, { guildIds: [], agentIds: [agentId] }]) {
      const viewer = operatorActor({ orgId: "org_home", actorId: "user_operator", actorName: "operator", guildId: GUILD_ID, agentId: null, hidden });
      const inspected = await inspectAgent(studio.deps, viewer, agent);
      assert.ok(!("repositories" in inspected.state.content));
      for (const prompt of [inspected.effective_prompt.content, await contextPrompt(agentId, hidden)]) {
        assert.doesNotMatch(prompt, GIT_TAG);
        assert.equal(repositorySection(prompt), null);
        assert.ok(!("repositories" in parsedState(prompt)));
        for (const text of ["infra", "/repos/", "trunk", REPOSITORIES_INTRO, "credential helper", "you can create branches", "State `repositories`", "Your turn\n  starts in it."]) {
          assert.ok(!prompt.includes(text), `unexpected: ${text}`);
        }
        assert.ok(prompt.includes('<capability name="scripts">'));
        assert.ok(prompt.includes('<capability name="harness">'));
      }
    }
  });
}
