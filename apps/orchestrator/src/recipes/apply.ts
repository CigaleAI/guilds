import { Type, type Static } from "typebox";
import { MAX_INSTANCES_PER_AGENT } from "../db/instances.js";
import type { ArtifactStore } from "../artifacts/store.js";
import { listServers } from "../connectors/servers.js";
import { countOrgAgents, countOrgBrowserAgents, countOrgSubscriptionAgents } from "../db/orgs.js";
import type { Queryable } from "../db/pg.js";
import { modelsService, type ModelsService } from "../llm/models.js";
import type { NotesStore } from "../notes/store.js";
import { OPEN_POLICY, remaining, type OrgPolicy } from "../policy/index.js";
import { registryClient, type RegistryClient } from "../registry/client.js";
import { pickEntry, type RegistryIndex } from "../registry/index.js";
import type { Schedules } from "../schedules/service.js";
import type { Scripts } from "../scripts/catalog.js";
import type { ValidationContext } from "./findings.js";
import type { RecipeDocument } from "../db/schema/index.js";

// What applying a recipe needs, and what the operator chooses on its preview. The apply itself
// is planned in plan.ts, created in skeleton.ts, walked through in checklist.ts, and closed in
// lifecycle.ts.

export type ApplyDeps = {
  db: Queryable;
  artifacts: ArtifactStore;
  notes: NotesStore;
  scripts: Scripts;
  schedules: Schedules;
  policy?: OrgPolicy;
  /** The registry a missing connector may install from: the box's `REGISTRY_URL` when absent, none when null. */
  registry?: RegistryClient | null;
  /** The organisation's connected providers and default model; core's own rows when absent. */
  models?: ModelsService;
};

/** The services an apply runs on: `ApplyDeps` with the policy, registry and models settled. */
export type RecipeApply = {
  db: Queryable;
  artifacts: ArtifactStore;
  notes: NotesStore;
  scripts: Scripts;
  schedules: Schedules;
  policy: OrgPolicy;
  registry: RegistryClient | null;
  models: ModelsService;
};

export function recipeApply(deps: ApplyDeps): RecipeApply {
  return {
    db: deps.db,
    artifacts: deps.artifacts,
    notes: deps.notes,
    scripts: deps.scripts,
    schedules: deps.schedules,
    policy: deps.policy ?? OPEN_POLICY,
    registry: deps.registry === undefined ? registryClient() : deps.registry,
    models: deps.models ?? modelsService(deps.db),
  };
}

/** How a connector a role needs is met: a login reused, or one created at the guild or the agent. */
const ConnectionDecisionSchema = Type.Object({
  server: Type.String(),
  action: Type.Union([Type.Literal("reuse"), Type.Literal("create")]),
  scope: Type.Union([Type.Literal("guild"), Type.Literal("agent")]),
  role: Type.Optional(Type.String()),
  connection_id: Type.Optional(Type.String()),
});

export type ConnectionDecision = Static<typeof ConnectionDecisionSchema>;

/** What becomes of a secret the recipe carries: reused, renamed, or skipped. */
const SecretDecisionSchema = Type.Object({
  name: Type.String(),
  action: Type.Union([Type.Literal("reuse"), Type.Literal("rename"), Type.Literal("skip")]),
  dest_name: Type.Optional(Type.String()),
});

export type SecretDecision = Static<typeof SecretDecisionSchema>;

/** The model the operator picked for a role on the apply preview. */
const ModelDecisionSchema = Type.Object({ role: Type.String(), model: Type.String() });

export type ModelDecision = Static<typeof ModelDecisionSchema>;

/** The harness the operator picked for a subscription role on the apply preview. */
const HarnessDecisionSchema = Type.Object({ role: Type.String(), harness: Type.String() });

export type HarnessDecision = Static<typeof HarnessDecisionSchema>;

/** What the operator decided on the apply preview; a choice left out takes the preview's default. */
export const ApplyChoicesSchema = Type.Object({
  execution_target: Type.Optional(Type.String({ minLength: 1 })),
  guild_name: Type.Optional(Type.String()),
  guild_id: Type.Optional(Type.String()),
  /** The name of each role's agent. */
  names: Type.Optional(Type.Array(Type.Object({ role: Type.String(), name: Type.String() }))),
  models: Type.Optional(Type.Array(ModelDecisionSchema)),
  /** The harness of each subscription role. */
  harnesses: Type.Optional(Type.Array(HarnessDecisionSchema)),
  connections: Type.Optional(Type.Array(ConnectionDecisionSchema)),
  secrets: Type.Optional(Type.Array(SecretDecisionSchema)),
  activate_keys: Type.Optional(Type.Array(Type.String())),
  /** The machine every role goes on; the organisation's only one when absent. */
  machine_id: Type.Optional(Type.String()),
});

export type ApplyChoices = Static<typeof ApplyChoicesSchema>;

type RegistryOffer = { version: string; verified: boolean };

/**
 * What the registry offers among the connectors `recipe` names that the box lacks and the
 * recipe does not carry; empty while offline or when the index cannot be read.
 */
async function registryOffers(
  apply: RecipeApply,
  recipe: RecipeDocument,
  servers: readonly string[],
): Promise<Map<string, RegistryOffer>> {
  const missing = new Set(
    recipe.connections.filter((item) => !servers.includes(item.server) && !item.manifest).map((item) => item.server),
  );
  if (!missing.size || apply.registry === null) {
    return new Map();
  }
  let index: RegistryIndex;
  try {
    index = await apply.registry.index();
  } catch {
    return new Map();
  }
  const offers = new Map<string, RegistryOffer>();
  for (const slug of missing) {
    const entry = pickEntry(index.connectors.filter((item) => item.slug === slug));
    if (entry) {
      offers.set(slug, { version: entry.version, verified: entry.verified });
    }
  }
  return offers;
}

/** The context a recipe validates against; given the recipe, what the registry offers for the connectors the box lacks. */
export async function validationContext(
  apply: RecipeApply,
  orgId: string,
  recipe?: RecipeDocument,
): Promise<ValidationContext> {
  const { limits } = await apply.policy.standing(orgId);
  const agents = await countOrgAgents(apply.db, orgId);
  const browsers = await countOrgBrowserAgents(apply.db, orgId);
  const coders = await countOrgSubscriptionAgents(apply.db, orgId);
  const servers = (await listServers(apply.db, { owner: { visibleTo: orgId }, enabled: true })).map((row) => row.slug);
  return {
    publishedServers: new Set(servers),
    ...(recipe ? { registryConnectors: await registryOffers(apply, recipe, servers) } : {}),
    remainingAgents: remaining(limits.maxAgents, agents),
    remainingBrowserAgents: remaining(limits.maxBrowserAgents, browsers),
    remainingSubscriptionAgents: remaining(limits.maxSubscriptionAgents, coders),
    maxInstancesPerAgent: Math.min(limits.maxInstancesPerAgent ?? 1, MAX_INSTANCES_PER_AGENT),
    groupLimit: 20,
    connectedProviders: await apply.models.connectedProviders(orgId),
  };
}
