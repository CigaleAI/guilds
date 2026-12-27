import { randomBytes } from "node:crypto";
import type { OutgoingHttpHeaders } from "node:http";
import { buildApp } from "../../src/app.js";
import { encryptPayload } from "../../src/credentials/crypto.js";
import { insertConnector, setConnectorOauthClient } from "../../src/db/connectors.js";
import { connectMcp, storeMcpToolListing } from "../../src/db/mcp.js";
import { newId } from "../../src/lib/ids.js";
import { OPERATOR_TOOL_RESULT_MAX_BYTES } from "../../src/mcp/operator-call.js";
import { mcpPool } from "../../src/mcp/pool.js";
import { CALL_TOOL_TIMEOUT_MS } from "../../src/mcp/session.js";
import { proxyFetch } from "../../src/net/http.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "./env.js";
import { templatesRoot } from "./fixtures.js";
import { startRenewingMcpFixture, type FixtureAnswer, type RenewingMcpFixture } from "./mcp-fixture.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "./postgres.js";

/** What the connector answers its renewed call: a refusal, or a result longer than an operator is shown. */
export type RenewedCallMode = "failure" | "result";

/** A login's tokens before a call renews it, `A`, and after, `B`. */
export type LoginTokenPair = Record<"accessA" | "refreshA" | "accessB" | "refreshB", string>;

/** An operator's call as its HTTP client and the connector saw it, with the tokens it ran with. */
export type RenewedOperatorCall = {
  tokens: LoginTokenPair;
  /** The text the connector answered the renewed call with. */
  answered: string;
  status: number;
  headers: OutgoingHttpHeaders;
  body: string;
  log: RenewingMcpFixture["log"];
};

/** The start every token has, which nothing else in a call has. */
export const TOKEN_MARK = "fake_";
const FRAGMENT_CHARS = 16;

function fakeToken(): string {
  return `${TOKEN_MARK}${randomBytes(16).toString("hex")}`;
}

/** The names of the tokens `text` holds 16 characters in a row of, or `start of a token` for the start of any. */
export function tokenFragmentsIn(text: string, tokens: LoginTokenPair): string[] {
  const found = Object.entries(tokens).flatMap(([name, token]) => {
    const windows = Array.from({ length: token.length - FRAGMENT_CHARS + 1 }, (_, at) => token.slice(at, at + FRAGMENT_CHARS));
    return windows.some((window) => text.includes(window)) ? [name] : [];
  });
  return text.includes(TOKEN_MARK) ? [...found, "start of a token"] : found;
}

/** The connector's answer in `mode`: a sentence and all four tokens, one of them across the place the text is cut. */
function renewedAnswer(mode: RenewedCallMode, tokens: LoginTokenPair): FixtureAnswer {
  const { accessA, refreshA, accessB, refreshB } = tokens;
  if (mode === "failure") {
    const text = `The test server refused this call. Old ${accessA}, renewed ${accessB}, refresh ${refreshA}. Next ${refreshB}. Try again later.`;
    return { status: 500, text };
  }
  const start = `The test server answered this call. Old ${accessA}, renewed ${accessB}, refresh ${refreshA}, next ${refreshB}. `;
  const beforeCut = OPERATOR_TOOL_RESULT_MAX_BYTES - FRAGMENT_CHARS * 2;
  return { status: 200, text: `${start.padEnd(beforeCut, "An ordinary sentence. ")} ${accessB} ${"More. ".repeat(100)}` };
}

/**
 * Calls a tool through `POST /api/mcp/connections/:connection_id/call`, on a database of its own, as
 * the operator of a login whose access token the connector refuses, so the call renews it.
 */
export async function callWithRenewedLogin(mode: RenewedCallMode): Promise<RenewedOperatorCall> {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const tokens = { accessA: fakeToken(), refreshA: fakeToken(), accessB: fakeToken(), refreshB: fakeToken() };
  const answer = renewedAnswer(mode, tokens);
  const fixture = await startRenewingMcpFixture();
  fixture.issues = [tokens.accessB];
  fixture.issuedRefresh = tokens.refreshB;
  fixture.refused = new Set([tokens.accessA]);
  fixture.answer = () => answer;

  const dbName = uniqueDbName("agent_platform_operator_call");
  const database = await connect(await createIsolatedDatabase(dbName));
  const db = database.pool;
  const notes = new NotesStore(tempDir("guilds-operator-call-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const mcp = mcpPool(db);
  // The connector listens on loopback, which the pool refuses by default.
  mcp.endpointFetch = proxyFetch("", CALL_TOOL_TIMEOUT_MS);
  const masterKey = Buffer.from(HEX_MASTER_KEY, "hex");
  const app = await buildApp(database, { db, notes, scripts: agentScripts(db), schedules: agentSchedules(db), mcp, masterKey });
  try {
    const now = new Date();
    const { id: serverId } = await insertConnector(
      db,
      {
        id: newId("mcp"),
        slug: "test_rotating",
        toolPrefix: "testrotating",
        ownerOrgId: "org_home",
        manifest: {
          slug: "test_rotating",
          display_name: "test-rotating",
          endpoint: { url: fixture.url },
          auth: { kind: "oauth" },
          description: "",
          setup_hint: "",
          tools: [],
        },
        source: "local",
        verified: false,
        publisher: "",
        enabled: true,
      },
      now,
    );
    await setConnectorOauthClient(db, serverId, { client_id: "client", client_secret: null, redirect_uris: [] }, now);
    const [ciphertext, nonce] = encryptPayload({ access_token: tokens.accessA, refresh_token: tokens.refreshA });
    const { id } = await connectMcp(
      db,
      {
        connectionId: newId("conn"),
        bindingId: newId("bind"),
        serverId,
        ownerScope: "org",
        ownerId: "org_home",
        ciphertext,
        nonce,
        status: "connected",
      },
      now,
    );
    const tool = { remote_name: "test-echo", namespaced_name: "testrotating_test-echo", description: "", input_schema: { type: "object" } };
    await storeMcpToolListing(db, id, { tools: [tool], startOff: null }, now);

    const response = await app.inject({
      method: "POST",
      url: `/api/mcp/connections/${id}/call`,
      headers: { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" },
      payload: { tool: tool.remote_name, arguments: { mode } },
    });
    const { statusCode: status, headers, body } = response;
    return { tokens, answered: answer.text, status, headers, body, log: fixture.log };
  } finally {
    await app.close();
    await database.close();
    await dropIsolatedDatabase(dbName);
    await fixture.close();
  }
}
