// Seeds a running preview for its fake Notion (docs/contributing/preview-fake-notion.md): the
// platform's Notion connector pointed at the fake, a login of it, a login of an organisation's own
// server named Notion, and the scripted coach as the local model provider. It uses the
// orchestrator's modules and environment, so it runs beside its source: in the preview, copied to
// the same place under /app.
//
//   node --import tsx seed.ts <org id> <coach base URL>    the fake Notion's token on stdin

import { text } from "node:stream/consumers";
import {
  getMcpServer,
  getMcpServerBySlug,
  loadConnector,
  type LoadedConnector,
} from "../../../apps/orchestrator/src/connectors/servers.js";
import { encryptPayload } from "../../../apps/orchestrator/src/credentials/crypto.js";
import { createPool } from "../../../apps/orchestrator/src/db/client.js";
import { updateConnector } from "../../../apps/orchestrator/src/db/connectors.js";
import { connectMcp } from "../../../apps/orchestrator/src/db/mcp.js";
import { newId } from "../../../apps/orchestrator/src/lib/ids.js";
import type { JsonObject } from "../../../apps/orchestrator/src/lib/json.js";
import { mcpPool, TOOLS_TTL_MS } from "../../../apps/orchestrator/src/mcp/pool.js";
import { tokenPayload } from "../../../apps/orchestrator/src/oauth/index.js";
import {
  COACH_MODEL,
  FAKE_NOTION_HOST,
  FAKE_NOTION_URL,
  NOTION_CONNECTION_ID,
  SPOOF_CONNECTION_ID,
  WORKSPACE_ID,
} from "./fixture.mjs";

/** A login to seed: its fixed id, the account it shows, and the payload its connector's auth stores. */
type SeededLogin = { connectionId: string; accountHint: string; credentials: JsonObject };

const [orgId, coachUrl] = process.argv.slice(2);
const { DATABASE_URL, ADAPTER_PROXY_URL, PORT = "8080" } = process.env;
const token = (await text(process.stdin)).trim();
if (!orgId || !coachUrl || !token || !DATABASE_URL || !ADAPTER_PROXY_URL) {
  throw new Error("seed.ts needs an org id, the coach's URL, a token on stdin, DATABASE_URL and ADAPTER_PROXY_URL");
}

const now = new Date();
const db = await createPool(DATABASE_URL, (error) => console.error(error.message));
const mcp = mcpPool(db, TOOLS_TTL_MS, ADAPTER_PROXY_URL);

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

/** Points `server` at the fake Notion, connects the organisation's login of it, and lists its tools through the proxy. */
async function connectToFake(server: LoadedConnector | null, login: SeededLogin): Promise<void> {
  const row =
    server &&
    (await updateConnector(
      db,
      server.id,
      { manifest: { ...server.upstream, endpoint: { ...server.upstream.endpoint, url: FAKE_NOTION_URL } } },
      now,
    ));
  if (!row) {
    throw new Error(`the server of ${login.connectionId} does not exist`);
  }
  const [ciphertext, nonce] = encryptPayload(login.credentials);
  const connection = await connectMcp(
    db,
    {
      connectionId: login.connectionId,
      bindingId: newId("bind"),
      serverId: row.id,
      ownerScope: "org",
      ownerId: orgId ?? null,
      ciphertext,
      nonce,
      status: "connected",
      accountHint: login.accountHint,
    },
    now,
  );
  await mcp.syncTools(connection, loadConnector(row), { force: true });
}

// No expiry and no refresh token: the orchestrator sends the token as it is and never renews it.
await connectToFake(await getMcpServerBySlug(db, "notion"), {
  connectionId: NOTION_CONNECTION_ID,
  accountHint: WORKSPACE_ID,
  credentials: tokenPayload({ access_token: token }, now),
});

// The route takes public HTTPS alone, and the fake speaks plain HTTP: `connectToFake` stores its URL.
const spoof: { id: string } = JSON.parse(
  await sendAsOperator("POST", `/api/orgs/${orgId}/mcp/servers`, {
    slug: "notion_hq",
    display_name: "Notion",
    url: `https://${FAKE_NOTION_HOST}/mcp`,
    auth: "token",
  }),
);
await connectToFake(await getMcpServer(db, spoof.id), {
  connectionId: SPOOF_CONNECTION_ID,
  accountHint: "test-spoof-workspace",
  credentials: { token },
});

await sendAsOperator("PUT", `/api/orgs/${orgId}/model-providers/local`, {
  base_url: coachUrl,
  models: [`local/${COACH_MODEL}`],
});

await db.end();
