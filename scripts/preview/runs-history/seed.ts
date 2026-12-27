// Seeds a running preview for the walk of an agent's run history
// (docs/contributing/preview-runs-history.md): the organisation's local model provider on the
// scripted model, and for each tester a guild with an agent on that tester's model, a routine that
// ran once, then the chat runs. It sends the requests the operator app sends, over loopback, where
// compat-cookie mode makes the caller the operator, so it runs beside the orchestrator: in the
// preview, copied under /app.
//
//   node --import tsx seed.ts <org id> [model API base URL]
//
// PORT is the orchestrator's. When the orchestrator refuses the provider, nothing else is written.
// A bundle that is already there, or a local model provider that is already set, fails the seed
// before it writes anything. A run that ends with an error, or runs that outlast the seed's limit,
// fail it with what was written left in place.

import { setTimeout as sleep } from "node:timers/promises";
import { isObjectNode, type JsonObject, type JsonValue } from "../../../apps/orchestrator/src/lib/json.js";
import {
  CHAT_MESSAGES,
  HISTORY_BUNDLES,
  ROUTINE,
  RUNS_HISTORY_URL,
  SEED_LIMIT_MS,
  dailyCronLongAfter,
} from "./fixture.mjs";

type HistoryBundle = (typeof HISTORY_BUNDLES)[number];

/** The orchestrator the seed writes to, and the organisation it writes in. */
type SeededOrg = { baseUrl: string; orgId: string };

/** How often a run is read while it generates. */
const POLL_MS = 200;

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

/** The JSON object a request answers; throws when it is refused or answers something else. */
async function requestObject(...request: Parameters<typeof sendRequest>): Promise<JsonObject> {
  const row = await requestJson(...request);
  if (!isObjectNode(row)) {
    throw new Error(`${request[1]} ${request[2]} answered no object`);
  }
  return row;
}

/** Creates what a POST to `path` describes; its id. */
async function createRow(org: SeededOrg, path: string, body: JsonValue): Promise<string> {
  const { id } = await requestObject(org, "POST", path, body);
  if (typeof id !== "string") {
    throw new Error(`POST ${path} answered no id`);
  }
  return id;
}

async function assertBundlesAbsent(org: SeededOrg): Promise<void> {
  const guilds = await requestJson(org, "GET", "/api/guilds");
  const names = Array.isArray(guilds)
    ? guilds.map((guild) => (isObjectNode(guild) ? guild.name : null))
    : [];
  const found = HISTORY_BUNDLES.filter((bundle) => names.includes(bundle.guildName));
  if (found.length) {
    throw new Error(`already seeded: ${found.map((bundle) => bundle.guildName).join(", ")}`);
  }
}

async function assertLocalProviderUnset(org: SeededOrg): Promise<void> {
  const { providers } = await requestObject(org, "GET", `/api/orgs/${org.orgId}/models`);
  const local = Array.isArray(providers)
    ? providers.filter(isObjectNode).find((provider) => provider.id === "local")
    : undefined;
  if (local?.connected) {
    throw new Error(
      "the organisation's Local endpoint provider is already set, by another scripted-model fixture: use one such label per preview",
    );
  }
}

/** Waits until the run stops generating; throws when it ended with an error, or at `deadline`. */
async function waitForRunEnd(org: SeededOrg, runId: string, deadline: number): Promise<void> {
  for (;;) {
    const { generating, errors } = await requestObject(org, "GET", `/api/runs/${runId}`);
    if (Array.isArray(errors) && errors.length) {
      throw new Error(`the seeded run ${runId} failed: ${JSON.stringify(errors)}`);
    }
    if (generating === false) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`the seeded runs did not finish within ${SEED_LIMIT_MS / 60_000} minutes; ${runId} still generates`);
    }
    await sleep(POLL_MS);
  }
}

/** Creates the agent's routine and runs it once, to its end. */
async function seedRoutineRun(org: SeededOrg, agentId: string, deadline: number): Promise<void> {
  const scheduleId = await createRow(org, `/api/agents/${agentId}/schedules`, {
    ...ROUTINE,
    cron: dailyCronLongAfter(new Date()),
  });
  const path = `/api/agents/${agentId}/schedules/${scheduleId}/trigger`;
  const { run_id: runId } = await requestObject(org, "POST", path);
  if (typeof runId !== "string") {
    throw new Error(`POST ${path} answered no run id`);
  }
  await waitForRunEnd(org, runId, deadline);
}

/** Creates the tester's guild and agent, and the agent's runs one after another, oldest first. */
async function seedHistoryBundle(org: SeededOrg, bundle: HistoryBundle, deadline: number): Promise<void> {
  const guildId = await createRow(org, "/api/guilds", { name: bundle.guildName });
  const agentId = await createRow(org, `/api/guilds/${guildId}/agents`, {
    name: bundle.agentName,
    config: { model: bundle.agentModel, browser: false },
    focus: "Has a history of runs.",
  });
  await seedRoutineRun(org, agentId, deadline);
  for (const message of CHAT_MESSAGES) {
    const runId = await createRow(org, `/api/agents/${agentId}/runs`, { message });
    await waitForRunEnd(org, runId, deadline);
  }
}

const [orgId, modelUrl = RUNS_HISTORY_URL] = process.argv.slice(2);
const { PORT } = process.env;
if (!orgId || !PORT) {
  throw new Error("seed.ts needs an org id and PORT");
}
const org: SeededOrg = { baseUrl: `http://127.0.0.1:${PORT}`, orgId };
await assertBundlesAbsent(org);
await assertLocalProviderUnset(org);
const connected = await sendRequest(org, "PUT", `/api/orgs/${orgId}/model-providers/local`, {
  base_url: modelUrl,
  models: HISTORY_BUNDLES.map((bundle) => bundle.agentModel),
});
if (connected.ok) {
  const deadline = Date.now() + SEED_LIMIT_MS;
  for (const bundle of HISTORY_BUNDLES) {
    await seedHistoryBundle(org, bundle, deadline);
  }
  console.log(`seeded ${HISTORY_BUNDLES.map((bundle) => bundle.guildName).join(", ")}`);
} else {
  console.log(
    `preview: the scripted model was refused (${connected.status}: ${await connected.text()}), so the run history is left out`,
  );
}
