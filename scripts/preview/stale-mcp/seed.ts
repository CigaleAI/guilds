// Seeds a running preview with one bundle for each tester (docs/contributing/preview-stale-mcp.md):
// a user with an organisation of their own, a guild, two agents, and a connector with two logins,
// one of them with a stale tool listing. It lists no tools itself, so the first page that shows the
// agent's tools refreshes them. Seeding again replaces the connectors, and with them the logins, the
// listings and the tool switches, so each bundle starts over.
//
// It uses the orchestrator's modules and environment, so it runs beside its source: in the preview,
// copied to the same place under /app.
//
//   node --import tsx seed.ts [connector URL]
//
// The secret the logins' tokens are made from is the line on stdin.

import { text } from "node:stream/consumers";
import { writeBinding } from "../../../apps/orchestrator/src/access/bindings.js";
import { addAgent } from "../../../apps/orchestrator/src/agents/service.js";
import { validateAgentConfig } from "../../../apps/orchestrator/src/agents/validation.js";
import { loadOperatorActor } from "../../../apps/orchestrator/src/artifacts/actors.js";
import { artifactStore } from "../../../apps/orchestrator/src/artifacts/store.js";
import { defaultTemplatesRoot } from "../../../apps/orchestrator/src/config/index.js";
import { namespacedName } from "../../../apps/orchestrator/src/connectors/naming.js";
import { encryptPayload } from "../../../apps/orchestrator/src/credentials/crypto.js";
import { createPool } from "../../../apps/orchestrator/src/db/client.js";
import {
  deleteConnector,
  getConnectorBySlug,
  insertConnector,
  type ConnectorRow,
} from "../../../apps/orchestrator/src/db/connectors.js";
import { insertGuild } from "../../../apps/orchestrator/src/db/guilds.js";
import { connectMcp, storeMcpToolListing } from "../../../apps/orchestrator/src/db/mcp.js";
import { listOrgsForUser, upsertOrgModelProvider } from "../../../apps/orchestrator/src/db/orgs.js";
import { type Queryable, withTransaction } from "../../../apps/orchestrator/src/db/pg.js";
import { getUser, insertUser, type UserRow } from "../../../apps/orchestrator/src/db/users.js";
import { newId } from "../../../apps/orchestrator/src/lib/ids.js";
import { NotesStore } from "../../../apps/orchestrator/src/notes/store.js";
import {
  bundleToken,
  privateToken,
  SELECTED_TOOL,
  STALE_BUNDLES,
  STALE_MCP_URL,
  STORED_TOOLS,
} from "./fixture.mjs";

type StaleBundle = (typeof STALE_BUNDLES)[number];

/** A login as the seed stores it: its owner, its token, and the tools it listed at `listedAt`. */
type SeededLogin = {
  ownerScope: "guild" | "agent";
  ownerId: string;
  token: string;
  tools: typeof STORED_TOOLS;
  listedAt: Date;
};

const LONG_AGO = new Date("2020-01-01T00:00:00.000Z");

/** The agents' model, on a local endpoint where nothing listens, so no run reaches a model. */
const OFFLINE_MODEL = "local/test-offline";
const OFFLINE_MODEL_URL = "http://127.0.0.1:9/v1";

async function requireOwnOrgId(db: Queryable, userId: string): Promise<string> {
  const [org] = await listOrgsForUser(db, userId);
  if (!org) {
    throw new Error(`${userId} has no organisation`);
  }
  return org.id;
}

/** Writes the bundle's user with their organisation, its model provider, the guild and its two agents. */
async function insertBundleGuild(db: Queryable, bundle: StaleBundle, now: Date): Promise<UserRow> {
  const user = await insertUser(db, { userId: bundle.userId, name: bundle.userName }, now);
  const orgId = await requireOwnOrgId(db, user.id);
  const [ciphertext, nonce] = encryptPayload({ api_key: "", base_url: OFFLINE_MODEL_URL });
  await upsertOrgModelProvider(
    db,
    {
      providerId: newId("mp"),
      orgId,
      provider: "local",
      ciphertext,
      nonce,
      keyHint: null,
      models: [OFFLINE_MODEL],
    },
    now,
  );
  const { guildId, guildName: name } = bundle;
  await insertGuild(db, { guildId, name, orgId, creatorUserId: user.id }, now);
  const templates = defaultTemplatesRoot();
  // With an artifact store, an agent gets its Memory there and no notes folder is written.
  const services = {
    db,
    artifacts: artifactStore(db, templates),
    notes: new NotesStore("", templates),
  };
  for (const [agentId, agentName] of [
    [bundle.agentId, bundle.agentName],
    [bundle.peerId, bundle.peerName],
  ] as const) {
    const config = validateAgentConfig({ model: OFFLINE_MODEL, browser: false });
    const agent = { agentId, guildId, name: agentName, config };
    const actor = await loadOperatorActor(db, user, { orgId, guildId, agentId });
    await addAgent(services, { agent, prompt: "", placement: {} }, actor, now);
  }
  return user;
}

/** Puts a new connector at `url` in place of the organisation's one under the bundle's slug. */
async function replaceBundleConnector(
  db: Queryable,
  bundle: StaleBundle,
  orgId: string,
  url: string,
): Promise<ConnectorRow> {
  const slug = bundle.connectorSlug;
  const seeded = await getConnectorBySlug(db, slug, orgId);
  if (seeded) {
    await deleteConnector(db, seeded.id);
  }
  // Written as a row: the API takes public HTTPS alone, and the fixture speaks plain HTTP.
  return insertConnector(
    db,
    {
      id: newId("mcp"),
      slug,
      toolPrefix: slug.replaceAll("_", ""),
      ownerOrgId: orgId,
      manifest: {
        slug,
        display_name: `test-stale-${bundle.tester}`,
        description: "A test connector whose offered tools changed since they were last listed.",
        endpoint: { url },
        auth: { kind: "token" },
      },
      source: "local",
      verified: false,
      publisher: "",
      enabled: true,
    },
    new Date(),
  );
}

async function insertLogin(
  db: Queryable,
  connector: ConnectorRow,
  login: SeededLogin,
  now: Date,
): Promise<void> {
  const [ciphertext, nonce] = encryptPayload({ token: login.token });
  const connection = await connectMcp(
    db,
    {
      connectionId: newId("conn"),
      bindingId: newId("bind"),
      serverId: connector.id,
      ownerScope: login.ownerScope,
      ownerId: login.ownerId,
      ciphertext,
      nonce,
      status: "connected",
      accountHint: `test-stale-${login.ownerScope}-login`,
    },
    now,
  );
  const tools = login.tools.map((tool) => ({
    remote_name: tool.name,
    namespaced_name: namespacedName(connector.tool_prefix, tool.name),
    description: tool.description,
    input_schema: tool.inputSchema,
    read_only_hint: tool.annotations.readOnlyHint,
    destructive_hint: tool.annotations.destructiveHint,
  }));
  await storeMcpToolListing(db, connection.id, { tools, startOff: null }, login.listedAt);
}

async function seedStaleBundle(
  db: Queryable,
  bundle: StaleBundle,
  url: string,
  secret: string,
): Promise<void> {
  const now = new Date();
  const user = (await getUser(db, bundle.userId)) ?? (await insertBundleGuild(db, bundle, now));
  const orgId = await requireOwnOrgId(db, user.id);
  const connector = await replaceBundleConnector(db, bundle, orgId, url);
  const { guildId, agentId, peerId } = bundle;
  const own: SeededLogin = {
    ownerScope: "guild",
    ownerId: guildId,
    token: bundleToken(secret, bundle),
    tools: STORED_TOOLS,
    listedAt: LONG_AGO,
  };
  const hidden: SeededLogin = {
    ownerScope: "agent",
    ownerId: peerId,
    token: privateToken(secret, bundle),
    tools: bundle.privateTools,
    listedAt: now,
  };
  await insertLogin(db, connector, own, now);
  await insertLogin(db, connector, hidden, now);
  await writeBinding(
    db,
    {
      bindingId: newId("bind"),
      catalogKind: "mcp_tool",
      catalogId: namespacedName(connector.tool_prefix, SELECTED_TOOL),
      scope: "agent",
      scopeId: agentId,
      enabled: true,
      connectionId: null,
    },
    now,
    await loadOperatorActor(db, user, { orgId, guildId, agentId }),
  );
}

const url = process.argv[2] ?? STALE_MCP_URL;
const secret = (await text(process.stdin)).trim();
const { DATABASE_URL } = process.env;
if (!secret || !DATABASE_URL) {
  throw new Error("seed.ts needs a secret on stdin, and DATABASE_URL");
}
const db = await createPool(DATABASE_URL, (error) => console.error(error.message));
try {
  await withTransaction(db, async (client) => {
    for (const bundle of STALE_BUNDLES) {
      await seedStaleBundle(client, bundle, url, secret);
    }
  });
} finally {
  await db.end();
}
for (const { tester, userId, guildId, agentId } of STALE_BUNDLES) {
  console.error(`stale connector, ${tester}: user ${userId}, guild ${guildId}, agent ${agentId}`);
}
