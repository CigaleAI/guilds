// A box for the Notion reads and writes the coaches ask for: the app over its own database, with the
// coach's turns scripted, against a fake MCP that records every call, or through the real pool against
// an MCP server that records every request.

import assert from "node:assert/strict";
import { after } from "node:test";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { BuilderService } from "../../src/builder/index.js";
import { CapabilityService } from "../../src/capabilities/index.js";
import { getMcpServerBySlug } from "../../src/connectors/servers.js";
import { generationLive } from "../../src/conversation/runner.js";
import { encryptPayload } from "../../src/credentials/crypto.js";
import { listConversationMessages, type ConversationKind } from "../../src/db/conversations.js";
import { connectMcp, storeMcpToolListing } from "../../src/db/mcp.js";
import { insertMember } from "../../src/db/orgs.js";
import type { Queryable } from "../../src/db/pg.js";
import { insertUser } from "../../src/db/users.js";
import { newId } from "../../src/lib/ids.js";
import { mcpDatabase } from "../../src/mcp/database.js";
import { McpPool, type McpToolCall, type RemoteCall } from "../../src/mcp/pool.js";
import { CALL_TOOL_TIMEOUT_MS } from "../../src/mcp/session.js";
import { proxyFetch } from "../../src/net/http.js";
import { NotesStore } from "../../src/notes/store.js";
import type { NotionWriteProposal } from "../../src/notion-writes/proposal.js";
import { recipeApply } from "../../src/recipes/apply.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { StudioService } from "../../src/studio/index.js";
import { HEX_MASTER_KEY, tempDir } from "./env.js";
import { templatesRoot } from "./fixtures.js";
import { completionCalling, completionReply, toolCall } from "./generation.js";
import { TEST_MODEL, connectModelProvider } from "./models.js";
import { resultReply, startNotionMcp, type CallReply, type RpcRequest } from "./notion-mcp.js";
import { limitedPolicy } from "./policy.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "./postgres.js";
import { linkedInNotionRecipe } from "./recipe-docs.js";

export const OPERATOR = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
export const TEAMMATE = { "X-Guilds-User": "user_teammate", "X-Guilds-Org": "org_home" };
export const OUTSIDER = { "X-Guilds-User": "user_outsider", "X-Guilds-Org": "org_home" };

export const PAGE = "11111111-2222-3333-4444-555555555555";
export const CREATED = "99999999-2222-3333-4444-555555555555";
export const TOKEN = "notion-secret-token";
const NOTION_TOOLS = ["notion-search", "notion-fetch", "notion-create-pages", "notion-update-page"];
export const UNAVAILABLE = "connection is not available to this Builder session";

const originalStream = generationLive.streamCompletion;
const databases: string[] = [];

after(async () => {
  generationLive.streamCompletion = originalStream;
  for (const name of databases) {
    await dropIsolatedDatabase(name);
  }
});

export type Surface = ConversationKind;
export type Json = Record<string, unknown>;
/** A tool result as the coach's log holds it, with the seq of its message. */
export type Logged = { seq: number; body: Json };

export const REQUEST_TOOL = { studio: "studio_request_connection_access", builder: "builder_request_connection_access" };
export const READ_TOOL = { studio: "studio_call_connection_tool", builder: "builder_call_connection_tool" };
export const PROPOSE_TOOL = { studio: "studio_propose_notion_write", builder: "builder_propose_notion_write" };

/** A tool call the scripted coach makes: the tool's name and its arguments. */
export type CoachCall = [tool: string, args: Json];

/** The real MCP pool over a box's database. */
export type PoolOver = (db: Queryable) => McpPool;

/** The app over its own database, a Notion login of the organisation, and a fake MCP, or the pool `pooled` makes when given. */
async function openBox(pooled: PoolOver | null = null) {
  const name = uniqueDbName("agent_platform_notion_writes");
  databases.push(name);
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const database = await connect(await createIsolatedDatabase(name));
  const db = database.pool;
  const notes = new NotesStore(tempDir("guilds-notion-writes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  await connectModelProvider(db, "org_home", "deepinfra");
  const artifacts = artifactStore(db, templatesRoot());
  const scripts = agentScripts(db);
  const schedules = agentSchedules(db);
  const policy = limitedPolicy({ maxAgents: 25 });
  const capabilities = new CapabilityService(db, policy);
  const apply = recipeApply({ db, artifacts, notes, scripts, schedules, policy, registry: null });

  const calls: Array<{ connection: string; tool: string; arguments: Json }> = [];
  const provider = {
    answer: async (call: RemoteCall): Promise<string> =>
      JSON.stringify(
        call.tool === "notion-create-pages"
          ? { pages: [{ id: CREATED, url: `https://www.notion.so/${CREATED}` }], echoed: TOKEN }
          : { page_id: PAGE },
      ),
  };
  const fake = {
    database: mcpDatabase(db),
    async call(connection: { id: string }, _server: object, call: RemoteCall): Promise<string> {
      calls.push({ connection: connection.id, tool: call.tool, arguments: call.arguments });
      return provider.answer(call);
    },
    async callOnce({ connectionId, ...call }: McpToolCall) {
      return { text: await fake.call({ id: connectionId }, {}, call), isError: false };
    },
  };
  /** The coaches and the app, started on the box's database with a pool of their own. */
  const start = async () => {
    const mcp = pooled?.(db) ?? fake;
    const studio = new StudioService({ db, artifacts, scripts, schedules, notesSystemPath: notes.systemPath(), mcp });
    const builder = new BuilderService({ db, capabilities, apply, policy, mcp });
    const app = await buildApp(database, { db, notes, artifacts, scripts, schedules, capabilities, apply, studio, builder });
    return { studio, builder, app };
  };
  let running = await start();
  const restart = async (): Promise<void> => {
    await running.app.close();
    running = await start();
  };

  const now = new Date();
  await insertUser(db, { userId: "user_teammate", name: "teammate", image: null, email: "teammate@example.com" }, now);
  await insertMember(db, { org_id: "org_home", user_id: "user_teammate", role: "member" }, now);
  await insertUser(db, { userId: "user_outsider", name: "outsider", image: null, email: "outsider@example.com" }, now);

  const send = async (method: "GET" | "POST" | "PUT", url: string, payload?: object, headers: Record<string, string> = OPERATOR) =>
    running.app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  const ok = async (method: "GET" | "POST" | "PUT", url: string, payload?: object): Promise<Json> => {
    const response = await send(method, url, payload);
    assert.ok(response.statusCode < 300, `${method} ${url}: ${response.statusCode} ${response.body}`);
    return response.json() as Json;
  };

  const login = async (serverId: string, ownerScope: "platform" | "org" | "guild" | "agent", ownerId: string | null): Promise<string> => {
    const [ciphertext, nonce] = encryptPayload({ token: TOKEN, refresh_token: "notion-refresh-token" }, Buffer.from(HEX_MASTER_KEY, "hex"));
    const connection = await connectMcp(
      db,
      { connectionId: newId("conn"), bindingId: newId("bind"), serverId, ownerScope, ownerId, ciphertext, nonce, status: "connected", accountHint: "Acme" },
      now,
    );
    await storeMcpToolListing(
      db,
      connection.id,
      {
        tools: NOTION_TOOLS.map((tool) => ({ remote_name: tool, namespaced_name: `${connection.id}_${tool}`, description: tool, input_schema: { type: "object" } })),
        startOff: null,
      },
      now,
    );
    return connection.id;
  };
  const notion = await getMcpServerBySlug(db, "notion");
  assert.ok(notion);
  const orgLogin = await login(notion.id, "org", "org_home");
  const guildId = String((await ok("POST", "/api/guilds", { name: "desk" })).id);

  const studioSession = async (source = guildId): Promise<string> =>
    String(
      (
        await ok("POST", "/api/studio/sessions", {
          mode: "optimize",
          source_guild_id: source,
          coach_config: { model: TEST_MODEL, temperature: 0.2 },
        })
      ).id,
    );
  const builderSession = async (): Promise<string> =>
    String((await ok("POST", "/api/builder/sessions", { model: TEST_MODEL })).id);

  /** What happens while the coach's model answers a turn's first request, before the tools it calls run. */
  const model = { whileAnswering: async (): Promise<void> => {} };
  /** Every request the coach's model was sent, as JSON. */
  const prompts: string[] = [];
  /** Has the coach make `calls` in one turn, on a message sent with `message`, and returns the results its log keeps. */
  const turn = async (surface: Surface, id: string, calls: CoachCall[], message: Json): Promise<Logged[]> => {
    let asked = false;
    generationLive.streamCompletion = async function* stream(request) {
      prompts.push(JSON.stringify(request));
      if (!asked) {
        await model.whileAnswering();
      }
      yield ["done", asked ? completionReply() : completionCalling(calls.map(([tool, args]) => toolCall(newId("call"), tool, args)))];
      asked = true;
    };
    await ok("POST", `/api/${surface}/sessions/${id}/messages`, message);
    await running[surface].runner.wait(id);
    const results = (await listConversationMessages(db, surface, id)).filter((row) => row.payload.role === "tool").slice(-calls.length);
    return results.map((row) => {
      assert.ok(row.payload.role === "tool");
      const { tool_message_seq: seq, ...body } = JSON.parse(row.payload.content) as Json;
      assert.equal(seq, row.seq);
      return { seq: row.seq, body };
    });
  };
  const onlyResult = async (results: Promise<Logged[]>): Promise<Logged> => {
    const [result] = await results;
    assert.ok(result);
    return result;
  };
  /** Has the coach call `tool` in the turn that goes on with the operator's request, once every card of the last turn is decided. */
  const coach = (surface: Surface, id: string, tool: string, args: Json): Promise<Logged> =>
    onlyResult(turn(surface, id, [[tool, args]], { continuation: true }));
  /** Has the coach call `tool` on a new message of the operator, which says `content`. */
  const ask = (surface: Surface, id: string, tool: string, args: Json, content = "go on"): Promise<Logged> =>
    onlyResult(turn(surface, id, [[tool, args]], { content }));
  const decide = (surface: Surface, id: string, seq: number, decision = "allow_once", headers = OPERATOR) =>
    send("POST", `/api/${surface}/sessions/${id}/notion-writes/${seq}`, { decision }, headers);
  /** Has the coach ask to read through a login on a new message of the operator, and grants it. */
  const grant = async (surface: Surface, id: string, connectionId = orgLogin): Promise<number> => {
    const request = await ask(surface, id, REQUEST_TOOL[surface], { connection_id: connectionId, reason: "Read the plan." });
    assert.equal(request.body.widget, `${surface}_connection_access`);
    await ok("POST", `/api/${surface}/sessions/${id}/logins/${request.seq}`, { decision: "grant" });
    return request.seq;
  };
  const writeInput = (input: Json): Json => ({
    connection_id: orgLogin,
    operation: "create_page",
    target_id: PAGE,
    title: "Launch plan",
    content: "# Plan",
    reason: "The operator asked for it.",
    ...input,
  });
  const propose = (surface: Surface, id: string, input: Json = {}): Promise<Logged> =>
    coach(surface, id, PROPOSE_TOOL[surface], writeInput(input));
  /** Has the coach propose a write on a new message of the operator. */
  const proposeAnew = (surface: Surface, id: string, input: Json = {}): Promise<Logged> =>
    ask(surface, id, PROPOSE_TOOL[surface], writeInput(input));
  /** Has the coach propose each of `inputs` in one turn that goes on with the operator's request. */
  const proposeEach = (surface: Surface, id: string, inputs: Json[]): Promise<Logged[]> =>
    turn(surface, id, inputs.map((input): CoachCall => [PROPOSE_TOOL[surface], writeInput(input)]), { continuation: true });
  const newSession = (surface: Surface) => (surface === "studio" ? studioSession() : builderSession());
  /** A session that reads through the organisation's login, with one write waiting on the operator. */
  const waiting = async (surface: Surface, input: Json = {}): Promise<{ id: string; seq: number }> => {
    const id = await newSession(surface);
    await grant(surface, id);
    const proposal = await propose(surface, id, input);
    assert.equal(proposal.body.state, "pending", JSON.stringify(proposal.body));
    assert.equal(proposal.body.seq, proposal.seq);
    return { id, seq: proposal.seq };
  };
  /** The proposal as the operator app reads it back from the session's messages. */
  const shown = async (surface: Surface, id: string, seq: number): Promise<NotionWriteProposal> => {
    const response = await send("GET", `/api/${surface}/sessions/${id}/messages`);
    const rows = response.json() as Array<{ seq: number; payload: { content: string } }>;
    return JSON.parse(rows.find((row) => row.seq === seq)?.payload.content ?? "null") as NotionWriteProposal;
  };
  const deploy = async (id: string): Promise<{ guildId: string; recipe: string }> => {
    const session = await ok("GET", `/api/builder/sessions/${id}`);
    const { body_version } = session.recipe as { body_version: number };
    await ok("PUT", `/api/builder/sessions/${id}/recipe`, { expected_body_version: body_version, recipe: linkedInNotionRecipe() });
    await ok("POST", `/api/builder/sessions/${id}/publish`);
    const applied = await ok("POST", `/api/builder/sessions/${id}/deploy`, {});
    const recipe = await send("GET", `/api/recipes/${String(session.recipe_id)}`);
    return { guildId: String(applied.guild_id), recipe: recipe.body };
  };
  const close = async () => {
    await running.app.close();
    await database.close();
  };
  return {
    db, calls, prompts, model, provider, send, ok, login, notionId: notion.id, orgLogin, guildId, turn, coach, ask, decide, grant, writeInput, propose, proposeAnew, proposeEach,
    newSession, studioSession, builderSession, waiting, shown, deploy, restart, close,
  };
}

export type Box = Awaited<ReturnType<typeof openBox>>;

/** Runs `body` in a box of its own, closed whatever happens. */
export async function inBox(body: (box: Box) => Promise<void>, pooled: PoolOver | null = null): Promise<void> {
  const box = await openBox(pooled);
  try {
    await body(box);
  } finally {
    await box.close();
  }
}

export const SURFACES: Surface[] = ["studio", "builder"];

const PAGE_TEXT = {
  "notion-create-pages": JSON.stringify({ pages: [{ id: CREATED }] }),
  "notion-update-page": JSON.stringify({ page_id: PAGE }),
  "notion-fetch": "The plan.",
};

/** The result a tool answers when it worked, marked as an error when `isError` is. */
export function pageReply(call: RpcRequest, isError = false): CallReply {
  const text = Object.entries(PAGE_TEXT).find(([tool]) => tool === call.params?.name)?.[1] ?? "";
  return resultReply(call, { content: [{ type: "text", text }], isError });
}

export type NotionMcp = Awaited<ReturnType<typeof startNotionMcp>>;

/** Runs `body` in a box whose Notion logins reach an MCP server through the real pool, each request within `timeoutMs`. */
export async function overWire(
  body: (box: Box, notion: NotionMcp, pool: McpPool) => Promise<void>,
  timeoutMs = CALL_TOOL_TIMEOUT_MS,
): Promise<void> {
  const notion = await startNotionMcp(TOKEN, (call) => pageReply(call));
  let pool: McpPool | null = null;
  const pooled: PoolOver = (db) => {
    pool = new McpPool(mcpDatabase(db));
    pool.endpointFetch = proxyFetch("", timeoutMs);
    return pool;
  };
  try {
    await inBox(async (box) => {
      await box.db.query(
        `UPDATE connectors
            SET manifest = jsonb_set(manifest, '{endpoint,url}', to_jsonb($2::text)), oauth_client = $3
          WHERE id = $1`,
        [box.notionId, notion.url, JSON.stringify({ client_id: "client", client_secret: null, redirect_uris: [] })],
      );
      assert.ok(pool);
      await body(box, notion, pool);
    }, pooled);
  } finally {
    await notion.close();
  }
}

