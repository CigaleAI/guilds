// Seeds a running preview for the walk of an agent's two instances
// (docs/contributing/preview-instances-hold.md): the organisation's local model provider on the
// scripted model, and for each tester a guild with an agent of two instances and an agent of one,
// both on that tester's model. It sends the requests the operator app sends, over loopback, where
// compat-cookie mode makes the caller the operator, so it runs beside the orchestrator: in the
// preview, copied under /app.
//
//   node --import tsx seed.ts <org id> [model API base URL]
//
// PORT is the orchestrator's, which must allow an agent two instances. When the orchestrator refuses
// the provider, nothing else is written. A bundle that is already there fails the seed before it
// writes anything.

import { isObjectNode, type JsonValue } from "../../../apps/orchestrator/src/lib/json.js";
import { HOLD_BUNDLES, INSTANCES_HOLD_URL } from "./fixture.mjs";

type HoldBundle = (typeof HOLD_BUNDLES)[number];

/** The orchestrator the seed writes to, and the organisation it writes in. */
type SeededOrg = { baseUrl: string; orgId: string };

function sendRequest(
  { baseUrl, orgId }: SeededOrg,
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: JsonValue,
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "X-Guilds-Org": orgId,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** The JSON a request answers; throws when it is refused. */
async function requestJson(...request: Parameters<typeof sendRequest>): Promise<JsonValue> {
  const response = await sendRequest(...request);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${request[1]} ${request[2]} answered ${response.status}: ${text}`);
  }
  return JSON.parse(text);
}

/** Creates what a POST to `path` describes; its id. */
async function createRow(org: SeededOrg, path: string, body: JsonValue): Promise<string> {
  const row = await requestJson(org, "POST", path, body);
  if (!isObjectNode(row) || typeof row.id !== "string") {
    throw new Error(`POST ${path} answered no id`);
  }
  return row.id;
}

async function assertBundlesAbsent(org: SeededOrg): Promise<void> {
  const guilds = await requestJson(org, "GET", "/api/guilds");
  const names = Array.isArray(guilds)
    ? guilds.map((guild) => (isObjectNode(guild) ? guild.name : null))
    : [];
  const found = HOLD_BUNDLES.filter((bundle) => names.includes(bundle.guildName));
  if (found.length) {
    throw new Error(`already seeded: ${found.map((bundle) => bundle.guildName).join(", ")}`);
  }
}

async function seedHoldBundle(org: SeededOrg, bundle: HoldBundle): Promise<void> {
  const guildId = await createRow(org, "/api/guilds", { name: bundle.guildName });
  const config = { model: bundle.agentModel, browser: false };
  const heldAgentId = await createRow(org, `/api/guilds/${guildId}/agents`, {
    name: bundle.heldAgent,
    config,
    focus: "Works on two instances until it is released.",
  });
  await createRow(org, `/api/agents/${heldAgentId}/instances`, { ordinal: 2 });
  await createRow(org, `/api/guilds/${guildId}/agents`, {
    name: bundle.releasingAgent,
    config,
    focus: "Releases the runs that are held.",
  });
}

const [orgId, modelUrl = INSTANCES_HOLD_URL] = process.argv.slice(2);
const { PORT } = process.env;
if (!orgId || !PORT) {
  throw new Error("seed.ts needs an org id and PORT");
}
const org: SeededOrg = { baseUrl: `http://127.0.0.1:${PORT}`, orgId };
await assertBundlesAbsent(org);
const connected = await sendRequest(org, "PUT", `/api/orgs/${orgId}/model-providers/local`, {
  base_url: modelUrl,
  models: HOLD_BUNDLES.map((bundle) => bundle.agentModel),
});
if (connected.ok) {
  for (const bundle of HOLD_BUNDLES) {
    await seedHoldBundle(org, bundle);
  }
  console.log(`seeded ${HOLD_BUNDLES.map((bundle) => bundle.guildName).join(", ")}`);
} else {
  console.log(
    `preview: the scripted model was refused (${connected.status}: ${await connected.text()}), so the held instances are left out`,
  );
}
