import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { hashPromptContent, writeAgentPrompt } from "../../src/artifacts/prompt.js";
import { operatorActor } from "../../src/artifacts/actors.js";
import type { Database } from "../../src/db/client.js";
import { insertGuild } from "../../src/db/guilds.js";
import { removeAgentScript, writeAgentScript } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { addTestAgent } from "../helpers/agents.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { agentConfig } from "../helpers/generation.js";

const dbName = uniqueDbName("agent_platform_agent_file_changes");
let database: Database;

const ORG = "org_home";
const GUILD = "guild_changes";
const AGENT = "a_changes";
const ACTOR = operatorActor({ orgId: ORG, actorId: "user_operator", actorName: "operator" });

before(async () => {
  database = await connect(await createIsolatedDatabase(dbName));
  const now = new Date();
  await insertGuild(database.pool, { guildId: GUILD, name: "changes", orgId: ORG }, now);
  await addTestAgent(database.pool, ORG, { agentId: AGENT, guildId: GUILD, name: "scribe", config: agentConfig({}) }, now);
});

after(async () => {
  await database.close();
  await dropIsolatedDatabase(dbName);
});

async function changes(): Promise<Array<{ display_path: string; operation: string; version: number }>> {
  const result = await database.pool.query<{ display_path: string; operation: string; version: number }>(
    `SELECT display_path, operation, version FROM file_changes WHERE org_id = $1 ORDER BY created_at, id`,
    [ORG],
  );
  return result.rows;
}

test("an agent's prompt and scripts log each create, update, and delete", async () => {
  const prompt = await writeAgentPrompt(database.pool, ACTOR, AGENT, { content: "Keep the notes tidy.\n" });
  assert.equal(prompt.content_hash, hashPromptContent("Keep the notes tidy.\n"));
  const script = {
    scriptId: "scr_tidy",
    agentId: AGENT,
    name: "tidy",
    description: "Tidies the notes.",
    parameters: null,
    source: "echo tidy",
    sourceHash: "h1",
  };
  await writeAgentScript(database.pool, script, ACTOR, new Date());
  await writeAgentScript(database.pool, { ...script, source: "echo tidier", sourceHash: "h2" }, ACTOR, new Date());
  assert.equal((await removeAgentScript(database.pool, ACTOR, AGENT, "tidy"))?.name, "tidy");
  assert.equal(await removeAgentScript(database.pool, ACTOR, AGENT, "tidy"), null);
  await writeAgentScript(database.pool, { ...script, sourceHash: "h3" }, ACTOR, new Date());
  const logged = (await changes()).map((row) => [row.operation, row.version]);
  assert.deepEqual(logged, [
    ["create", 1],
    ["create", 1],
    ["update", 2],
    ["create", 1],
    ["update", 2],
    ["delete", 2],
    ["create", 3],
  ]);
  const paths = new Set((await changes()).map((row) => row.display_path));
  assert.equal(paths.size, 3, "the prompt, the Memory the agent was created with, and the script");
});
