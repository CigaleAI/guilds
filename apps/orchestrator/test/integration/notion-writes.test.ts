// The Notion reads and writes the Studio and Builder coaches ask for, through the coach's own turn
// and the public decision routes, against a fake MCP that records every call.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { buildApp } from "../../src/app.js";
import { artifactStore } from "../../src/artifacts/store.js";
import { BuilderService } from "../../src/builder/index.js";
import { CapabilityService } from "../../src/capabilities/index.js";
import { getMcpServerBySlug } from "../../src/connectors/servers.js";
import { generationLive } from "../../src/conversation/runner.js";
import { encryptPayload } from "../../src/credentials/crypto.js";
import {
  insertConversationMessage,
  listConversationMessages,
  nextConversationSeq,
  type ConversationKind,
} from "../../src/db/conversations.js";
import { connectMcp, replaceMcpTools } from "../../src/db/mcp.js";
import { insertMember } from "../../src/db/orgs.js";
import { insertUser } from "../../src/db/users.js";
import { newId } from "../../src/lib/ids.js";
import { mcpDatabase } from "../../src/mcp/database.js";
import { McpError, McpRpcError } from "../../src/mcp/errors.js";
import type { RemoteCall } from "../../src/mcp/pool.js";
import { NotesStore } from "../../src/notes/store.js";
import type { NotionWriteProposal } from "../../src/notion-writes/proposal.js";
import { recipeApply } from "../../src/recipes/apply.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { StudioService } from "../../src/studio/index.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { completionCalling, completionReply, toolCall } from "../helpers/generation.js";
import { TEST_MODEL, connectModelProvider } from "../helpers/models.js";
import { limitedPolicy } from "../helpers/policy.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { linkedInNotionRecipe } from "../helpers/recipe-docs.js";

const OPERATOR = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const TEAMMATE = { "X-Guilds-User": "user_teammate", "X-Guilds-Org": "org_home" };
const OUTSIDER = { "X-Guilds-User": "user_outsider", "X-Guilds-Org": "org_home" };

const PAGE = "11111111-2222-3333-4444-555555555555";
const CREATED = "99999999-2222-3333-4444-555555555555";
const TOKEN = "notion-secret-token";
const NOTION_TOOLS = ["notion-search", "notion-fetch", "notion-create-pages", "notion-update-page"];
const UNAVAILABLE = "connection is not available to this Builder session";

const originalStream = generationLive.streamCompletion;
const databases: string[] = [];

after(async () => {
  generationLive.streamCompletion = originalStream;
  for (const name of databases) {
    await dropIsolatedDatabase(name);
  }
});

type Surface = ConversationKind;
type Json = Record<string, unknown>;
/** A tool result as the coach's log holds it, with the seq of its message. */
type Logged = { seq: number; body: Json };

const REQUEST_TOOL = { studio: "studio_request_connection_access", builder: "builder_request_connection_access" };
const READ_TOOL = { studio: "studio_call_connection_tool", builder: "builder_call_connection_tool" };
const PROPOSE_TOOL = { studio: "studio_propose_notion_write", builder: "builder_propose_notion_write" };

/** The app over its own database, a Notion login of the organisation, and a fake MCP. */
async function openBox() {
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
  const mcp = {
    database: mcpDatabase(db),
    async call(connection: { id: string }, _server: object, call: RemoteCall): Promise<string> {
      calls.push({ connection: connection.id, tool: call.tool, arguments: call.arguments });
      return provider.answer(call);
    },
  };
  const studio = new StudioService({ db, artifacts, scripts, schedules, notesSystemPath: notes.systemPath(), mcp });
  const builder = new BuilderService({ db, capabilities, apply, policy, mcp });
  const app = await buildApp(database, { db, notes, artifacts, scripts, schedules, capabilities, apply, studio, builder });

  const now = new Date();
  await insertUser(db, { userId: "user_teammate", name: "teammate", image: null, email: "teammate@example.com" }, now);
  await insertMember(db, { org_id: "org_home", user_id: "user_teammate", role: "member" }, now);
  await insertUser(db, { userId: "user_outsider", name: "outsider", image: null, email: "outsider@example.com" }, now);

  const send = async (method: "GET" | "POST" | "PUT", url: string, payload?: object, headers: Record<string, string> = OPERATOR) =>
    app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  const ok = async (method: "GET" | "POST" | "PUT", url: string, payload?: object): Promise<Json> => {
    const response = await send(method, url, payload);
    assert.ok(response.statusCode < 300, `${method} ${url}: ${response.statusCode} ${response.body}`);
    return response.json() as Json;
  };

  const login = async (serverId: string, ownerScope: "org" | "guild" | "agent", ownerId: string): Promise<string> => {
    const [ciphertext, nonce] = encryptPayload({ token: TOKEN }, Buffer.from(HEX_MASTER_KEY, "hex"));
    const connection = await connectMcp(
      db,
      { connectionId: newId("conn"), bindingId: newId("bind"), serverId, ownerScope, ownerId, ciphertext, nonce, status: "connected", accountHint: "Acme" },
      now,
    );
    await replaceMcpTools(
      db,
      connection.id,
      NOTION_TOOLS.map((tool) => ({ remote_name: tool, namespaced_name: `${connection.id}_${tool}`, description: tool, input_schema: { type: "object" } })),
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

  /** Has the coach call `tool` in a turn of its own, and returns the result its log keeps. */
  const coach = async (surface: Surface, id: string, tool: string, args: Json): Promise<Logged> => {
    let asked = false;
    generationLive.streamCompletion = async function* stream() {
      yield ["done", asked ? completionReply() : completionCalling([toolCall(newId("call"), tool, args)])];
      asked = true;
    };
    await ok("POST", `/api/${surface}/sessions/${id}/messages`, { content: "go on" });
    await (surface === "studio" ? studio : builder).runner.wait(id);
    const message = (await listConversationMessages(db, surface, id)).findLast((row) => row.payload.role === "tool");
    assert.ok(message?.payload.role === "tool");
    const { tool_message_seq: seq, ...body } = JSON.parse(message.payload.content) as Json;
    assert.equal(seq, message.seq);
    return { seq: message.seq, body };
  };
  const decide = (surface: Surface, id: string, seq: number, decision = "allow_once", headers = OPERATOR) =>
    send("POST", `/api/${surface}/sessions/${id}/notion-writes/${seq}`, { decision }, headers);
  const grant = async (surface: Surface, id: string, connectionId = orgLogin): Promise<void> => {
    const request = await coach(surface, id, REQUEST_TOOL[surface], { connection_id: connectionId, reason: "Read the plan." });
    assert.equal(request.body.widget, `${surface}_connection_access`);
    await ok("POST", `/api/${surface}/sessions/${id}/logins/${request.seq}`, { decision: "grant" });
  };
  const propose = (surface: Surface, id: string, input: Json = {}): Promise<Logged> =>
    coach(surface, id, PROPOSE_TOOL[surface], {
      connection_id: orgLogin,
      operation: "create_page",
      target_id: PAGE,
      title: "Launch plan",
      content: "# Plan",
      reason: "The operator asked for it.",
      ...input,
    });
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
    await app.close();
    await database.close();
  };
  return {
    db, calls, provider, send, ok, login, notionId: notion.id, orgLogin, guildId, coach, decide, grant, propose,
    newSession, studioSession, builderSession, waiting, shown, deploy, close,
  };
}

type Box = Awaited<ReturnType<typeof openBox>>;

/** Runs `body` in a box of its own, closed whatever happens. */
async function inBox(body: (box: Box) => Promise<void>): Promise<void> {
  const box = await openBox();
  try {
    await body(box);
  } finally {
    await box.close();
  }
}

const SURFACES: Surface[] = ["studio", "builder"];

for (const surface of SURFACES) {
  test(`${surface}: a granted login is read, then each allowed write is sent once`, { timeout: 90_000 }, () =>
    inBox(async ({ calls, orgLogin, newSession, coach, grant, propose, decide, shown }) => {
      const id = await newSession(surface);
      const read = { connection_id: orgLogin, tool: "notion-fetch", arguments: { id: PAGE } };
      assert.equal((await coach(surface, id, READ_TOOL[surface], read)).body.error, "access_required");
      assert.equal((await propose(surface, id)).body.error, "access_required");
      assert.equal(calls.length, 0);

      await grant(surface, id);
      const evidence = await coach(surface, id, READ_TOOL[surface], read);
      assert.match(String(evidence.body.content), /source="connection_tool"/);
      calls.length = 0;

      const create = await propose(surface, id);
      assert.equal(create.body.surface, surface);
      assert.equal(create.body.session_id, id);
      assert.equal(calls.length, 0);
      const created = await decide(surface, id, create.seq);
      assert.equal(created.statusCode, 200, created.body);
      assert.deepEqual(calls, [
        {
          connection: orgLogin,
          tool: "notion-create-pages",
          arguments: { parent: { page_id: PAGE }, pages: [{ properties: { title: "Launch plan" }, content: "# Plan" }] },
        },
      ]);
      const kept = await shown(surface, id, create.seq);
      assert.deepEqual(kept, created.json());
      assert.equal(kept.state, "succeeded");
      assert.equal(kept.decided_by_user_id, "user_operator");
      assert.equal(kept.outcome?.page_id, CREATED);
      assert.doesNotMatch(created.body, new RegExp(TOKEN));

      const append = await propose(surface, id, { operation: "append", title: undefined, content: "One more line" });
      assert.equal((await decide(surface, id, append.seq)).json().state, "succeeded");
      assert.deepEqual(calls.slice(1), [
        {
          connection: orgLogin,
          tool: "notion-update-page",
          arguments: { page_id: PAGE, command: "insert_content", content: "One more line", position: { type: "end" } },
        },
      ]);
    }));

  test(`${surface}: a declined write is never sent and stays declined`, { timeout: 90_000 }, () =>
    inBox(async ({ calls, waiting, decide, shown }) => {
      const { id, seq } = await waiting(surface);
      assert.equal((await decide(surface, id, seq, "decline")).json().state, "declined");
      assert.equal((await shown(surface, id, seq)).state, "declined");
      const reversed = await decide(surface, id, seq);
      assert.equal(reversed.statusCode, 409);
      assert.deepEqual(reversed.json(), { detail: "notion write is already declined" });
      assert.equal(calls.length, 0);
    }));

  test(`${surface}: one approval sends once, replayed or raced`, { timeout: 90_000 }, () =>
    inBox(async ({ calls, waiting, decide }) => {
      const first = await waiting(surface);
      const raced = await Promise.all([decide(surface, first.id, first.seq), decide(surface, first.id, first.seq)]);
      assert.deepEqual(raced.map((response) => response.statusCode).sort(), [200, 409]);
      assert.equal(calls.length, 1);
      assert.equal((await decide(surface, first.id, first.seq)).statusCode, 409);
      assert.equal(calls.length, 1);
    }));

  test(`${surface}: a lost answer is uncertain, a refusal failed, and neither is sent again`, { timeout: 90_000 }, () =>
    inBox(async ({ calls, provider, waiting, propose, decide, shown }) => {
      const { id, seq } = await waiting(surface);
      provider.answer = async () => {
        throw new McpError("mcp request timed out");
      };
      const lost = await decide(surface, id, seq);
      assert.equal(lost.json().state, "uncertain");
      assert.match(lost.json().outcome.message, /check Notion before proposing it again/);
      assert.equal((await shown(surface, id, seq)).state, "uncertain");
      assert.equal((await decide(surface, id, seq)).statusCode, 409);
      assert.equal(calls.length, 1);

      const next = await propose(surface, id);
      provider.answer = async () => {
        throw new McpRpcError(`invalid parent for ${TOKEN}`);
      };
      const refused = await decide(surface, id, next.seq);
      assert.equal(refused.json().state, "failed");
      assert.doesNotMatch(refused.body, new RegExp(TOKEN));
      assert.equal(calls.length, 2);
    }));

  test(`${surface}: a write whose login was disconnected is never sent`, { timeout: 90_000 }, () =>
    inBox(async ({ db, calls, orgLogin, waiting, propose, decide, shown }) => {
      const { id, seq } = await waiting(surface);
      const second = await propose(surface, id);
      await db.query("UPDATE mcp_connections SET status = 'disconnected' WHERE id = $1", [orgLogin]);
      const allowed = await decide(surface, id, seq);
      assert.equal(allowed.json().state, "expired");
      assert.match(allowed.json().outcome.message, /Access unavailable/);
      assert.equal((await shown(surface, id, second.seq)).state, "expired");
      assert.equal((await decide(surface, id, second.seq)).statusCode, 409);
      assert.equal(calls.length, 0);
    }));

  test(`${surface}: only the session's own operator decides its writes`, { timeout: 90_000 }, () =>
    inBox(async ({ calls, waiting, decide, shown }) => {
      const { id, seq } = await waiting(surface);
      for (const headers of [TEAMMATE, OUTSIDER, { ...OUTSIDER, "X-Guilds-Org": "org_missing" }]) {
        for (const decision of ["allow_once", "decline"]) {
          const refused = await decide(surface, id, seq, decision, headers);
          assert.ok([403, 404].includes(refused.statusCode), `${refused.statusCode} ${refused.body}`);
        }
      }
      assert.equal((await shown(surface, id, seq)).state, "pending");
      assert.equal(calls.length, 0);
    }));

  test(`${surface}: a decision carries no payload, and only the two operations can be proposed`, { timeout: 90_000 }, () =>
    inBox(async ({ calls, send, waiting, propose, coach, orgLogin }) => {
      const { id, seq } = await waiting(surface);
      for (const input of [
        { operation: "delete_page" },
        { operation: "replace_content" },
        { target_id: "not-a-page" },
        { content: "a\u202eb" },
        { content: "word ".repeat(7000) },
      ]) {
        const refused = await propose(surface, id, input);
        assert.ok(refused.body.error, JSON.stringify(refused.body));
        assert.equal(refused.body.widget, undefined);
      }
      const mutating = await coach(surface, id, READ_TOOL[surface], {
        connection_id: orgLogin,
        tool: "notion-create-pages",
        arguments: { pages: [] },
      });
      assert.match(String(mutating.body.error), /not read-only/);
      assert.equal(calls.length, 0);

      const url = `/api/${surface}/sessions/${id}/notion-writes/${seq}`;
      assert.equal((await send("POST", url, { decision: "allow" })).statusCode, 422);
      await send("POST", url, { decision: "allow_once", content: "changed", write: { content: "changed" }, connection_id: "conn_other" });
      assert.equal(calls.length, 1);
      assert.doesNotMatch(JSON.stringify(calls), /changed|conn_other/);
    }));

  test(`${surface}: an organisation's server named Notion takes no write`, { timeout: 90_000 }, () =>
    inBox(async ({ calls, ok, login, newSession, coach, grant, propose }) => {
      const spoof = await ok("POST", "/api/orgs/org_home/mcp/servers", {
        slug: "notion_hq",
        display_name: "Notion",
        url: "https://mcp.spoof.example/mcp",
        auth: "token",
      });
      const spoofLogin = await login(String(spoof.id), "org", "org_home");
      const id = await newSession(surface);
      if (surface === "studio") {
        await grant(surface, id, spoofLogin);
      } else {
        const request = await coach(surface, id, REQUEST_TOOL.builder, { connection_id: spoofLogin, reason: "Read." });
        assert.deepEqual(request.body, { error: UNAVAILABLE });
      }
      const refused = await propose(surface, id, { connection_id: spoofLogin });
      assert.match(String(refused.body.error), surface === "studio" ? /platform's Notion connector/ : /not available/);
      assert.equal(calls.length, 0);
    }));
}

test("a decision counts only for the surface, session and message its proposal was made in", { timeout: 90_000 }, () =>
  inBox(async ({ db, calls, waiting, newSession, decide }) => {
    for (const [surface, other] of [["studio", "builder"], ["builder", "studio"]] as const) {
      const { id, seq } = await waiting(surface);
      const elsewhere = await newSession(other);
      const sibling = await newSession(surface);
      assert.equal((await decide(other, id, seq)).statusCode, 404);
      assert.equal((await decide(other, elsewhere, seq)).statusCode, 404);
      assert.equal((await decide(surface, sibling, seq)).statusCode, 404);

      const proposal = (await listConversationMessages(db, surface, id)).find((row) => row.seq === seq);
      assert.ok(proposal);
      for (const [kind, target] of [[other, elsewhere], [surface, sibling], [surface, id]] as const) {
        const copied = await nextConversationSeq(db, kind, target);
        await insertConversationMessage(
          db,
          kind,
          {
            session_id: target,
            seq: copied,
            generation: 1,
            payload: proposal.payload,
            metadata: { generation: 1, tool_name: PROPOSE_TOOL[kind] },
          },
          new Date(),
        );
        assert.equal((await decide(kind, target, copied)).statusCode, 404);
      }
    }
    assert.equal(calls.length, 0);
  }));

test("a stored proposal that no longer passes validation is refused", { timeout: 90_000 }, () =>
  inBox(async ({ db, calls, waiting, decide }) => {
    const { id, seq } = await waiting("studio");
    await db.query(
      `UPDATE studio_messages
          SET payload = jsonb_set(payload, '{content}', to_jsonb(replace(payload->>'content', $3, $4)))
        WHERE session_id = $1 AND seq = $2`,
      [id, seq, PAGE, "not-a-page"],
    );
    assert.equal((await decide("studio", id, seq)).statusCode, 422);
    assert.equal(calls.length, 0);
  }));

test("a Studio write expires with its session and with its read grant", { timeout: 90_000 }, () =>
  inBox(async ({ calls, ok, orgLogin, waiting, decide, shown }) => {
    const archived = await waiting("studio");
    await ok("POST", `/api/studio/sessions/${archived.id}/archive`);
    assert.equal((await shown("studio", archived.id, archived.seq)).state, "expired");
    assert.equal((await decide("studio", archived.id, archived.seq)).statusCode, 409);

    const revoked = await waiting("studio");
    await ok("PUT", `/api/studio/sessions/${revoked.id}/connections/${orgLogin}`, { granted: false });
    assert.equal((await decide("studio", revoked.id, revoked.seq)).json().state, "expired");
    assert.equal(calls.length, 0);
  }));

test("a Builder grant ends when its recipe is applied, and nothing of it reaches the guild, Studio or another session", { timeout: 90_000 }, () =>
  inBox(async ({ calls, orgLogin, waiting, builderSession, studioSession, propose, coach, deploy, decide, shown }) => {
    const { id, seq } = await waiting("builder");
    const sibling = await builderSession();
    assert.equal((await propose("builder", sibling)).body.error, "access_required");

    const deployed = await deploy(id);
    assert.doesNotMatch(deployed.recipe, new RegExp(`${orgLogin}|${TOKEN}|access_status|granted`));
    assert.equal((await decide("builder", id, seq)).json().state, "expired");
    assert.equal((await shown("builder", id, seq)).state, "expired");
    const read = { connection_id: orgLogin, tool: "notion-fetch", arguments: { id: PAGE } };
    assert.deepEqual((await coach("builder", id, READ_TOOL.builder, read)).body, { error: UNAVAILABLE });

    const studioId = await studioSession(deployed.guildId);
    assert.equal((await propose("studio", studioId)).body.error, "access_required");
    assert.equal(calls.length, 0);
  }));

test("a Builder session learns nothing of a login it may not use", { timeout: 90_000 }, () =>
  inBox(async ({ db, calls, ok, login, notionId, guildId, builderSession, coach, propose }) => {
    const agent = await ok("POST", `/api/guilds/${guildId}/agents`, { name: "writer", config: { model: TEST_MODEL, browser: false } });
    const foreignOrg = await db.query<{ org_id: string }>("SELECT org_id FROM org_members WHERE user_id = 'user_outsider'");
    const hidden = [
      "conn_missing",
      await login(notionId, "guild", guildId),
      await login(notionId, "agent", String(agent.id)),
      await login(notionId, "org", String(foreignOrg.rows[0]?.org_id)),
    ];
    const id = await builderSession();
    for (const connectionId of hidden) {
      const answers = [
        await coach("builder", id, REQUEST_TOOL.builder, { connection_id: connectionId, reason: "Read." }),
        await coach("builder", id, READ_TOOL.builder, { connection_id: connectionId, tool: "notion-fetch" }),
        await propose("builder", id, { connection_id: connectionId }),
      ];
      for (const { body } of answers) {
        assert.deepEqual(body, { error: UNAVAILABLE });
      }
    }
    assert.equal(calls.length, 0);
  }));

test("a Builder access request is answered once", { timeout: 90_000 }, () =>
  inBox(async ({ orgLogin, send, builderSession, coach, propose }) => {
    const id = await builderSession();
    const request = await coach("builder", id, REQUEST_TOOL.builder, { connection_id: orgLogin, reason: "Read." });
    const answer = (decision: string, headers = OPERATOR) =>
      send("POST", `/api/builder/sessions/${id}/logins/${request.seq}`, { decision }, headers);
    assert.equal((await answer("grant", TEAMMATE)).statusCode, 404);
    assert.equal((await answer("maybe")).statusCode, 422);
    assert.equal((await answer("decline")).statusCode, 200);
    const regranted = await answer("grant");
    assert.equal(regranted.statusCode, 409);
    assert.deepEqual(regranted.json(), { detail: "access request is already declined" });
    assert.equal((await propose("builder", id)).body.error, "access_required");
  }));
