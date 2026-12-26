// Seeds a running preview for its rotating connector (docs/contributing/preview-fake-mcp.md): the
// organisation's own OAuth server pointed at the fake, a login of it, the scripted model as the
// local model provider, and an agent on that model, the only one the login is on for. It uses the
// orchestrator's modules and environment, so it runs beside its source: in the preview, copied to
// the same place under /app.
//
//   node --import tsx seed.ts <org id> <guild id> <model base URL>
//
// The login's access token and its refresh token are the two lines on stdin.

import { text } from "node:stream/consumers";
import { getMcpServer, loadConnector } from "../../../apps/orchestrator/src/connectors/servers.js";
import { encryptPayload } from "../../../apps/orchestrator/src/credentials/crypto.js";
import { createPool } from "../../../apps/orchestrator/src/db/client.js";
import { setConnectorOauthClient, updateConnector } from "../../../apps/orchestrator/src/db/connectors.js";
import { connectMcp } from "../../../apps/orchestrator/src/db/mcp.js";
import { newId } from "../../../apps/orchestrator/src/lib/ids.js";
import type { JsonObject } from "../../../apps/orchestrator/src/lib/json.js";
import { mcpPool } from "../../../apps/orchestrator/src/mcp/pool.js";
import { tokenPayload } from "../../../apps/orchestrator/src/oauth/index.js";
import {
  ACCOUNT_HINT,
  AGENT_NAME,
  CONNECTION_ID,
  CONNECTOR_NAME,
  CONNECTOR_SLUG,
  FAKE_MCP_HOST,
  FAKE_MCP_URL,
  FAKE_MODEL,
  OAUTH_CLIENT_ID,
} from "./fixture.mjs";

const [orgId, guildId, modelUrl] = process.argv.slice(2);
const { DATABASE_URL, PORT = "8080" } = process.env;
const [accessToken, refreshToken] = (await text(process.stdin)).trim().split("\n");
if (!orgId || !guildId || !modelUrl || !accessToken || !refreshToken || !DATABASE_URL) {
  throw new Error("seed.ts needs an org id, a guild id, the model's URL, two tokens on stdin, and DATABASE_URL");
}

/** Sends `body` to the orchestrator over loopback, where compat-cookie mode makes the caller the operator. */
async function sendAsOperator(method: "POST" | "PUT", path: string, body: JsonObject): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer = await response.text();
  if (!response.ok) {
    throw new Error(`${method} ${path} answered ${response.status}: ${answer}`);
  }
  return answer;
}

const now = new Date();
const db = await createPool(DATABASE_URL, (error) => console.error(error.message));

// The route takes public HTTPS alone, and the fake speaks plain HTTP: its URL is stored below.
const created: { id: string } = JSON.parse(
  await sendAsOperator("POST", `/api/orgs/${orgId}/mcp/servers`, {
    slug: CONNECTOR_SLUG,
    display_name: CONNECTOR_NAME,
    url: `https://${FAKE_MCP_HOST}/mcp`,
    auth: "oauth",
  }),
);
const server = await getMcpServer(db, created.id);
if (!server) {
  throw new Error(`the server ${CONNECTOR_SLUG} was not stored`);
}
const manifest = { ...server.upstream, endpoint: { ...server.upstream.endpoint, url: FAKE_MCP_URL } };
await updateConnector(db, server.id, { manifest }, now);
const client = { client_id: OAUTH_CLIENT_ID, client_secret: null, redirect_uris: [] };
const row = await setConnectorOauthClient(db, server.id, client, now);
if (!row) {
  throw new Error(`the server ${CONNECTOR_SLUG} is gone`);
}

// No expiry: the orchestrator sends the access token as it is, and renews it when a call is refused.
const [ciphertext, nonce] = encryptPayload(
  tokenPayload({ access_token: accessToken, refresh_token: refreshToken }, now),
);
const connection = await connectMcp(
  db,
  {
    connectionId: CONNECTION_ID,
    bindingId: newId("bind"),
    serverId: row.id,
    ownerScope: "org",
    ownerId: orgId,
    ciphertext,
    nonce,
    status: "connected",
    accountHint: ACCOUNT_HINT,
    bind: false,
  },
  now,
);
await mcpPool(db).syncTools(connection, loadConnector(row), { force: true });

await sendAsOperator("PUT", `/api/orgs/${orgId}/model-providers/local`, {
  base_url: modelUrl,
  models: [`local/${FAKE_MODEL}`],
});
const agent: { id: string } = JSON.parse(
  await sendAsOperator("POST", `/api/guilds/${guildId}/agents`, {
    name: AGENT_NAME,
    config: { model: `local/${FAKE_MODEL}` },
    focus: "Calls the rotating connector once for each message.",
  }),
);
await sendAsOperator("PUT", "/api/bindings", {
  catalog_kind: "mcp",
  catalog_id: row.id,
  scope: "agent",
  scope_id: agent.id,
  enabled: true,
  connection_id: connection.id,
});

await db.end();
