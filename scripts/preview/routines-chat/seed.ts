// Seeds a running preview for the chat walk of the routine tools
// (docs/contributing/preview-routines-chat.md): the organisation's local model provider on the
// scripted model, and for each tester a guild, an agent on that model with the routine tools on, and
// one routine that stays. It sends the requests the operator app sends, over loopback, where
// compat-cookie mode makes the caller the operator, so it runs beside the orchestrator: in the
// preview, copied under /app.
//
//   node --import tsx seed.ts <org id> [model API base URL]
//
// PORT is the orchestrator's. When the orchestrator refuses the provider, nothing else is written. A
// bundle that is already there fails the seed before it writes anything.

import { isObjectNode, type JsonValue } from "../../../apps/orchestrator/src/lib/json.js";
import {
  AGENT_MODEL,
  CHAT_BUNDLES,
  CHAT_TOOLS,
  ROUTINE_INSTRUCTION,
  ROUTINES_CHAT_URL,
} from "./fixture.mjs";

type ChatBundle = (typeof CHAT_BUNDLES)[number];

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
  const found = CHAT_BUNDLES.filter((bundle) => names.includes(bundle.guildName));
  if (found.length) {
    throw new Error(`already seeded: ${found.map((bundle) => bundle.guildName).join(", ")}`);
  }
}

/** Once a year, at the start of the month six months from `now`, so no preview lasts until it fires. */
function distantCron(now: Date): string {
  return `0 0 1 ${((now.getUTCMonth() + 6) % 12) + 1} *`;
}

async function seedChatBundle(org: SeededOrg, bundle: ChatBundle): Promise<void> {
  const guildId = await createRow(org, "/api/guilds", { name: bundle.guildName });
  const agentId = await createRow(org, `/api/guilds/${guildId}/agents`, {
    name: bundle.agentName,
    config: { model: AGENT_MODEL, browser: false },
    focus: "Creates, lists and deletes its own routines.",
  });
  for (const tool of CHAT_TOOLS) {
    await requestJson(org, "PUT", "/api/bindings", {
      catalog_kind: "native_tool",
      catalog_id: tool,
      scope: "agent",
      scope_id: agentId,
      enabled: true,
    });
  }
  await createRow(org, `/api/agents/${agentId}/schedules`, {
    description: bundle.keptRoutine,
    instruction: ROUTINE_INSTRUCTION,
    cron: distantCron(new Date()),
  });
}

const [orgId, modelUrl = ROUTINES_CHAT_URL] = process.argv.slice(2);
const { PORT } = process.env;
if (!orgId || !PORT) {
  throw new Error("seed.ts needs an org id and PORT");
}
const org: SeededOrg = { baseUrl: `http://127.0.0.1:${PORT}`, orgId };
await assertBundlesAbsent(org);
const connected = await sendRequest(org, "PUT", `/api/orgs/${orgId}/model-providers/local`, {
  base_url: modelUrl,
  models: [AGENT_MODEL],
});
if (connected.ok) {
  for (const bundle of CHAT_BUNDLES) {
    await seedChatBundle(org, bundle);
  }
  console.log(`seeded ${CHAT_BUNDLES.map((bundle) => bundle.guildName).join(", ")}`);
} else {
  console.log(
    `preview: the scripted model was refused (${connected.status}: ${await connected.text()}), so the routines chat is left out`,
  );
}
