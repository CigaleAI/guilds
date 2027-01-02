import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { insertMember } from "../../src/db/orgs.js";
import { createRun } from "../../src/db/runs.js";
import { insertUser } from "../../src/db/users.js";
import { generationLoop, type GenerationLoop } from "../../src/generation/index.js";
import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import type { JsonObject } from "../../src/lib/json.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import { runObjectives } from "../../src/objectives/run.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { invokeTool } from "../../src/toolbox/index.js";
import { addTestAgent } from "./agents.js";
import { HEX_MASTER_KEY, tempDir } from "./env.js";
import { templatesRoot } from "./fixtures.js";
import { agentConfig, runSnapshot } from "./generation.js";
import { ExportSandboxes } from "./live.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "./postgres.js";
import { toolFixture } from "./toolbox.js";

export type Headers = Record<string, string>;

/** The owner of the home organisation, who administers every guild a test opens. */
export const OWNER: Headers = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
/** A member of the organisation a test's guild has as an operator. */
export const TEAMMATE: Headers = { "X-Guilds-User": "user_teammate_obj", "X-Guilds-Org": "org_home" };
/** A member of the organisation who operates no guild. */
export const BYSTANDER: Headers = { "X-Guilds-User": "user_bystander_obj", "X-Guilds-Org": "org_home" };
export const JSON_BODY = { "content-type": "application/json" };

const HASHES = { systemPromptHash: "s", agentPromptHash: "t", memoryPromptHash: "m" };

/** An agent of a test's guild, with one of its runs. */
export type Member = { agentId: string; agentName: string; runId: string };

/** A guild, its two agents with a run each, and the path of the guild's routes. */
export type Room = Member & { guildId: string; base: string; peer: Member };

/** What a tool call answered: its text, and the error it recorded, null when it had none. */
export type ToolAnswer = { text: string; error: string | null; truncated: boolean; maxBytes: number | null };

/** An orchestrator on its own database, for tests that read and write objectives through tools and routes. */
export type ObjectiveWorld = {
  app: FastifyInstance;
  db: Awaited<ReturnType<typeof connect>>["pool"];
  generation: GenerationLoop;
  /** The notes folders of the agents; an agent has none until a test gives it one. */
  notes: NotesStore;
  /** Opens a guild the owner administers and the teammate operates, with two agents. */
  room(visibility?: "org" | "private"): Promise<Room>;
  /** Adds a run of the agent, and returns its id. */
  run(agentId: string): Promise<string>;
  /** Calls the tool `name` with `args` from the member's run, as the model does. */
  call(place: Room, name: string, args: JsonObject, as?: Member & { secrets?: Record<string, string> }): Promise<ToolAnswer>;
  close(): Promise<void>;
};

export async function objectiveWorld(label: string): Promise<ObjectiveWorld> {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const dbName = uniqueDbName(`agent_platform_${label}`);
  const database = await connect(await createIsolatedDatabase(dbName));
  const db = database.pool;
  const notes = new NotesStore(tempDir(`guilds-${label}-notes-`), templatesRoot());
  await notes.ensureSystemPrompt();
  const workspaceRoot = tempDir(`guilds-${label}-workspaces-`);
  const generation = generationLoop(db, {
    mcp: mcpPool(db),
    notes,
    workspaceRoot,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: new ExportSandboxes(workspaceRoot),
  });
  const app = await buildApp(database, { db, notes, scripts: agentScripts(db), schedules: agentSchedules(db), generation });
  for (const [userId, name] of [["user_teammate_obj", "teammate-obj"], ["user_bystander_obj", "bystander-obj"]] as const) {
    await insertUser(db, { userId, name, image: null, email: `${name}@example.com` }, new Date());
    await insertMember(db, { org_id: "org_home", user_id: userId, role: "member" }, new Date());
  }
  const tools = runObjectives(db, generation.objectives);
  let guilds = 0;
  let runs = 0;

  async function run(agentId: string): Promise<string> {
    runs += 1;
    const runId = `r_${label}_${runs}`;
    await createRun(
      db,
      {
        runId,
        agentId,
        instanceId: primaryInstanceId(agentId),
        configSnapshot: runSnapshot(),
        systemContent: "sys",
        promptContent: "prompt",
        userContent: null,
        ...HASHES,
      },
      new Date(),
    );
    return runId;
  }

  async function member(guildId: string, role: string): Promise<Member> {
    const agentId = `a_${label}_${guilds}_${role}`;
    const agentName = `${role}-${label}-${guilds}`;
    await addTestAgent(db, "org_home", { agentId, guildId, name: agentName, config: agentConfig({}) }, new Date());
    return { agentId, agentName, runId: await run(agentId) };
  }

  return {
    app,
    db,
    generation,
    notes,
    run,
    async room(visibility = "org") {
      guilds += 1;
      const created = await app.inject({
        method: "POST",
        url: "/api/guilds",
        headers: { ...OWNER, ...JSON_BODY },
        payload: { name: `${label}-room-${guilds}`, visibility },
      });
      assert.equal(created.statusCode, 201, created.body);
      const guildId = String(created.json().id);
      const added = await app.inject({
        method: "PUT",
        url: `/api/guilds/${guildId}/operators/user_teammate_obj`,
        headers: { ...OWNER, ...JSON_BODY },
        payload: { role: "operator" },
      });
      assert.equal(added.statusCode, 200, added.body);
      const scout = await member(guildId, "scout");
      const peer = await member(guildId, "builder");
      return { guildId, base: `/api/guilds/${guildId}`, ...scout, peer };
    },
    async call(place, name, args, as = place) {
      const fixture = toolFixture({
        run_id: as.runId,
        agent_id: as.agentId,
        agent_name: as.agentName,
        guild_id: place.guildId,
        sandbox: null,
        secrets: as.secrets ?? {},
        objectives: tools,
        group_chat: generation.groupChat,
        requests: generation.requests,
      });
      runs += 1;
      const [message, metadata] = await invokeTool(fixture.services, fixture.run, fixture.hooks, {
        id: `call_${label}_${runs}`,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      });
      assert.equal(typeof message.content, "string");
      return {
        text: String(message.content),
        error: metadata.error ?? null,
        truncated: metadata.truncated ?? false,
        maxBytes: metadata.max_bytes ?? null,
      };
    },
    async close() {
      await app.close();
      await generation.close();
      await database.close();
      await dropIsolatedDatabase(dbName);
    },
  };
}

/** The id of the objective a call of `objective_create` opened. */
export function createdId(answer: ToolAnswer): string {
  const id = /^created objective id=(\S+)/.exec(answer.text)?.[1];
  assert.ok(id, `no objective id in ${answer.text}`);
  return id;
}
