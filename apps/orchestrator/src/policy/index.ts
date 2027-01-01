import type { ExecutionTargets } from "./targets.js";
import {
  countOrgAgents,
  countOrgBrowserAgents,
  countOrgGuilds,
  countOrgSubscriptionAgents,
} from "../db/orgs.js";
import { bindQuery, type Queryable } from "../db/pg.js";
import {
  modelSourceOf,
  TOOL_RESULT_MAX_BYTES_CEILING,
  type AgentConfig,
  type CoachRunLimits,
} from "../db/schema/index.js";
import { MAX_INSTANCES_PER_AGENT } from "../db/instances.js";
import { countMachineInstances } from "../db/machines.js";
import { claimMonthlyStudioBuilderRun } from "../db/usage.js";

// Organisation policy (docs/architecture/extension-points.md): the caps an organisation works under and
// whether it may work at all. Core checks them here; an extension says what they are.

export type CoachKind = "studio" | "builder";

export const COACH_RUN_LIMITS: Record<CoachKind, CoachRunLimits> = {
  studio: { max_tokens: 8192, max_tool_calls: 40, max_input_tokens: 100_000 },
  builder: { max_tokens: 25000, max_tool_calls: 40, max_input_tokens: 200_000 },
};

/** An organisation's caps; null leaves that one uncapped. */
export type OrgLimits = {
  /** What sets them, as a refusal names it: "plan limit reached: agents". */
  source: string;
  /** Instances, every agent's counted: an agent with one instance counts once. */
  maxAgents: number | null;
  /** Instances of the agents with Browser on. */
  maxBrowserAgents: number | null;
  /** Instances of the subscription agents. */
  maxSubscriptionAgents: number | null;
  /** Machines the organisation runs its agents on. */
  maxMachines: number | null;
  /** Instances on one machine, every agent's counted. */
  maxAgentsPerMachine: number | null;
  /** Instances of one agent; 1 when left out, null for as many as the schema's ceiling of 8, and never above it. */
  maxInstancesPerAgent?: number | null;
  maxGuilds: number | null;
  maxConcurrentRuns: number | null;
  /** Studio and Builder generations a month, counted together. */
  monthlyCoachRuns: number | null;
  /** Remote MCP servers the organisation adds of its own. */
  maxMcpServers: number | null;
  /** The highest tool result limit the organisation sets, in bytes; 256 KB when left out, and never above it. */
  maxToolResultBytes?: number;
  /** Calls a month on a connector's platform login, by connector slug; a slug absent is uncapped. */
  monthlyConnectorCalls: Readonly<Record<string, number>>;
  coach: Record<CoachKind, CoachRunLimits>;
};

/** A refusal under the policy; a route answers with its status and message. */
export class PolicyError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "PolicyError";
    this.status = status;
  }
}

export class LimitError extends PolicyError {
  cap: string;

  constructor(source: string, cap: string) {
    super(409, `${source} limit reached: ${cap}`);
    this.name = "LimitError";
    this.cap = cap;
  }
}

export type OrgStanding = {
  limits: OrgLimits;
  /** Why the organisation may not create agents or run generations now; null while it may. */
  blocked: PolicyError | null;
};

export type OrgPolicy = {
  targets?: ExecutionTargets;
  standing(orgId: string, now?: Date): Promise<OrgStanding>;
};

export const UNLIMITED: OrgLimits = {
  source: "instance",
  maxAgents: null,
  maxBrowserAgents: null,
  maxSubscriptionAgents: null,
  maxMachines: null,
  maxAgentsPerMachine: null,
  maxInstancesPerAgent: 1,
  maxGuilds: null,
  maxConcurrentRuns: null,
  monthlyCoachRuns: null,
  maxMcpServers: null,
  maxToolResultBytes: TOOL_RESULT_MAX_BYTES_CEILING,
  monthlyConnectorCalls: {},
  coach: COACH_RUN_LIMITS,
};

/** How many instances the limits let one agent have: one when unsaid, core's ceiling when uncapped, and never above it. */
export function instancesPerAgent(limits: Pick<OrgLimits, "maxInstancesPerAgent">): number {
  const max = limits.maxInstancesPerAgent;
  if (max === undefined) {
    return 1;
  }
  return max === null ? MAX_INSTANCES_PER_AGENT : Math.min(max, MAX_INSTANCES_PER_AGENT);
}

/** The highest tool result limit the limits allow, in bytes: core's ceiling when unsaid, and never above it. */
export function toolResultCeiling(limits: Pick<OrgLimits, "maxToolResultBytes">): number {
  return Math.min(limits.maxToolResultBytes ?? TOOL_RESULT_MAX_BYTES_CEILING, TOOL_RESULT_MAX_BYTES_CEILING);
}

/** Refuses a tool result limit of `bytes` above the one the organisation's policy allows. */
export async function assertToolResultLimitAllowed(policy: OrgPolicy, orgId: string, bytes: number): Promise<void> {
  const { limits } = await policy.standing(orgId);
  if (bytes > toolResultCeiling(limits)) {
    throw new LimitError(limits.source, "tool result bytes");
  }
}

/** Core's policy: nothing is capped and every organisation may work. */
export const OPEN_POLICY: OrgPolicy = {
  async standing() {
    return { limits: UNLIMITED, blocked: null };
  },
};

/** Core's policy with `maxInstancesPerAgent` instances allowed per agent, the box's setting. */
export function openPolicy(maxInstancesPerAgent: number): OrgPolicy {
  if (maxInstancesPerAgent === 1) {
    return OPEN_POLICY;
  }
  const limits = { ...UNLIMITED, maxInstancesPerAgent };
  return {
    async standing() {
      return { limits, blocked: null };
    },
  };
}

/** Admission checks the refusal even when every individual cap is unlimited. */
export async function executionLimits(policy: OrgPolicy, orgId: string, now?: Date): Promise<OrgLimits> {
  const { limits, blocked } = await policy.standing(orgId, now);
  if (blocked) throw blocked;
  return limits;
}

/** Recheck long-lived access without overlapping reads or revoking a later session. */
export function watchExecution(policy: OrgPolicy, orgId: string, revoke: () => void, current?: () => Promise<boolean>): () => void {
  if (policy === OPEN_POLICY && !current) return () => undefined;
  let closed = false;
  function refused(): void {
    if (!closed) revoke();
  }
  function check(): void {
    void Promise.all([executionLimits(policy, orgId), current?.()]).then(([, valid]) => {
      if (valid === false) return refused();
      if (!closed) timer = setTimeout(check, 30_000).unref();
    }, refused);
  }
  let timer = setTimeout(check, 30_000).unref();
  return () => {
    closed = true;
    clearTimeout(timer);
  };
}

/** Whether an agent counts against `maxSubscriptionAgents`: a subscription agent, which holds a harness, does. */
export function countsAsSubscriptionAgent(config: Pick<AgentConfig, "model">): boolean {
  return modelSourceOf(config).kind === "subscription";
}

/** The live counts the caps are checked against. */
function orgCounts(db: Queryable) {
  return {
    countOrgAgents: bindQuery(db, countOrgAgents),
    countOrgBrowserAgents: bindQuery(db, countOrgBrowserAgents),
    countOrgSubscriptionAgents: bindQuery(db, countOrgSubscriptionAgents),
    countOrgGuilds: bindQuery(db, countOrgGuilds),
  };
}

export type OrgCounts = ReturnType<typeof orgCounts>;

/** The live counts the machine caps are checked against. */
function machineCounts(db: Queryable) {
  return {
    countMachineInstances: bindQuery(db, countMachineInstances),
  };
}

export type MachineCounts = ReturnType<typeof machineCounts>;

/** How many more of a capped thing fit; null when it is uncapped. */
export function remaining(limit: number | null, count: number): number | null {
  return limit === null ? null : Math.max(0, limit - count);
}

/**
 * The instances a write adds, every agent's counted, and how many of them belong to an agent with
 * Browser on and to a subscription agent. A new agent adds one; so does each instance added to it.
 */
export type AddedAgents = { agents: number; browserAgents: number; subscriptionAgents: number };

/** The settings of an agent the caps of a new instance of it, its first included, are checked by. */
export type CappedAgentConfig = Pick<AgentConfig, "browser" | "model">;

export async function assertCanCreateAgents(
  policy: OrgPolicy,
  db: Queryable,
  orgId: string,
  adding: AddedAgents,
): Promise<void> {
  await assertCanCreateAgentsThrough(policy, orgCounts(db), orgId, adding);
}

/** `assertCanCreateAgents` through `counts`, the dependencies object a unit test fakes. */
export async function assertCanCreateAgentsThrough(
  policy: OrgPolicy,
  counts: OrgCounts,
  orgId: string,
  adding: AddedAgents,
): Promise<void> {
  const limits = await executionLimits(policy, orgId);
  if (limits.maxAgents !== null && (await counts.countOrgAgents(orgId)) + adding.agents > limits.maxAgents) {
    throw new LimitError(limits.source, "agents");
  }
  if (
    adding.browserAgents &&
    limits.maxBrowserAgents !== null &&
    (await counts.countOrgBrowserAgents(orgId)) + adding.browserAgents > limits.maxBrowserAgents
  ) {
    throw new LimitError(limits.source, "browser-enabled agents");
  }
  if (
    adding.subscriptionAgents &&
    limits.maxSubscriptionAgents !== null &&
    (await counts.countOrgSubscriptionAgents(orgId)) + adding.subscriptionAgents > limits.maxSubscriptionAgents
  ) {
    throw new LimitError(limits.source, "subscription agents");
  }
}

/** `maxAgents`, `maxBrowserAgents` and `maxSubscriptionAgents` hold one more instance of an agent with `config`: a new agent, or an instance added to one. */
export async function assertCanCreateAgent(
  policy: OrgPolicy,
  db: Queryable,
  orgId: string,
  config: CappedAgentConfig,
): Promise<void> {
  await assertCanCreateAgentThrough(policy, orgCounts(db), orgId, config);
}

/** `assertCanCreateAgent` through `counts`, the dependencies object a unit test fakes. */
export async function assertCanCreateAgentThrough(
  policy: OrgPolicy,
  counts: OrgCounts,
  orgId: string,
  config: CappedAgentConfig,
): Promise<void> {
  await assertCanCreateAgentsThrough(policy, counts, orgId, {
    agents: 1,
    browserAgents: config.browser ? 1 : 0,
    subscriptionAgents: countsAsSubscriptionAgent(config) ? 1 : 0,
  });
}

/** A cap a repository write holds to inside its transaction, and the error it refuses with. */
export type HeldCap = { max: number; refuse: () => Error };

/**
 * `maxMachines` caps the organisation's machines. The insert counts them under the
 * organisation's lock, so concurrent creates cannot pass it; null leaves them uncapped.
 */
export async function machineCap(policy: OrgPolicy, orgId: string): Promise<HeldCap | null> {
  const limits = await executionLimits(policy, orgId);
  if (limits.maxMachines === null) {
    return null;
  }
  return { max: limits.maxMachines, refuse: () => new LimitError(limits.source, "machines") };
}

/** The agents a placement puts on one machine. */
export type PlacedAgents = { machineId: string; agents: number };

/**
 * `maxAgentsPerMachine` caps the agents one machine takes. Returns the cap, which placement holds
 * to inside its transaction; null when there is none.
 */
export async function assertCanPlaceAgents(
  policy: OrgPolicy,
  db: Queryable,
  orgId: string,
  placed: PlacedAgents,
): Promise<number | null> {
  return assertCanPlaceAgentsThrough(policy, machineCounts(db), orgId, placed);
}

/** `assertCanPlaceAgents` through `counts`, the dependencies object a unit test fakes. */
export async function assertCanPlaceAgentsThrough(
  policy: OrgPolicy,
  counts: MachineCounts,
  orgId: string,
  placed: PlacedAgents,
): Promise<number | null> {
  const limits = await executionLimits(policy, orgId);
  if (
    limits.maxAgentsPerMachine !== null
    && (await counts.countMachineInstances(placed.machineId)) + placed.agents > limits.maxAgentsPerMachine
  ) {
    throw new LimitError(limits.source, "agents per machine");
  }
  return limits.maxAgentsPerMachine;
}

/** `maxGuilds` caps the organisation's live guilds. */
export async function assertCanCreateGuild(policy: OrgPolicy, db: Queryable, orgId: string): Promise<void> {
  await assertCanCreateGuildThrough(policy, orgCounts(db), orgId);
}

/** `assertCanCreateGuild` through `counts`, the dependencies object a unit test fakes. */
export async function assertCanCreateGuildThrough(policy: OrgPolicy, counts: OrgCounts, orgId: string): Promise<void> {
  const limits = await executionLimits(policy, orgId);
  if (limits.maxGuilds !== null && (await counts.countOrgGuilds(orgId)) >= limits.maxGuilds) {
    throw new LimitError(limits.source, "guilds");
  }
}

/** Switching Browser on for an agent takes one more of the organisation's browser agents for each of its `instances`. */
export async function assertCanEnableBrowser(
  policy: OrgPolicy,
  db: Queryable,
  orgId: string,
  instances: number,
): Promise<void> {
  await assertCanEnableBrowserThrough(policy, orgCounts(db), orgId, instances);
}

/** `assertCanEnableBrowser` through `counts`, the dependencies object a unit test fakes. */
export async function assertCanEnableBrowserThrough(
  policy: OrgPolicy,
  counts: OrgCounts,
  orgId: string,
  instances: number,
): Promise<void> {
  const limits = await executionLimits(policy, orgId);
  if (
    limits.maxBrowserAgents !== null &&
    (await counts.countOrgBrowserAgents(orgId)) + instances > limits.maxBrowserAgents
  ) {
    throw new LimitError(limits.source, "browser-enabled agents");
  }
}

/** Moving an agent onto a subscription takes one more of the organisation's subscription agents for each of its `instances`. */
export async function assertCanAddSubscriptionAgent(
  policy: OrgPolicy,
  db: Queryable,
  orgId: string,
  instances: number,
): Promise<void> {
  await assertCanAddSubscriptionAgentThrough(policy, orgCounts(db), orgId, instances);
}

/** `assertCanAddSubscriptionAgent` through `counts`, the dependencies object a unit test fakes. */
export async function assertCanAddSubscriptionAgentThrough(
  policy: OrgPolicy,
  counts: OrgCounts,
  orgId: string,
  instances: number,
): Promise<void> {
  const limits = await executionLimits(policy, orgId);
  if (
    limits.maxSubscriptionAgents !== null &&
    (await counts.countOrgSubscriptionAgents(orgId)) + instances > limits.maxSubscriptionAgents
  ) {
    throw new LimitError(limits.source, "subscription agents");
  }
}

/** The month's Studio and Builder runs, claimed on `db`: the pool, or the transaction that starts the run. */
function coachRunClaims(db: Queryable) {
  return { claimMonthlyStudioBuilderRun: bindQuery(db, claimMonthlyStudioBuilderRun) };
}

export type CoachRunClaims = ReturnType<typeof coachRunClaims>;

/**
 * Counts one Studio or Builder generation against the month on `db`, the pool or the transaction
 * that starts the run, refusing it past `monthlyCoachRuns`.
 */
export async function claimCoachRun(
  policy: OrgPolicy,
  db: Queryable,
  orgId: string,
  now = new Date(),
): Promise<void> {
  await claimCoachRunThrough(policy, coachRunClaims(db), orgId, now);
}

/** `claimCoachRun` through `claims`, the dependencies object a unit test fakes. */
export async function claimCoachRunThrough(
  policy: OrgPolicy,
  claims: CoachRunClaims,
  orgId: string,
  now = new Date(),
): Promise<void> {
  const limits = await executionLimits(policy, orgId, now);
  const claimed = await claims.claimMonthlyStudioBuilderRun(orgId, now, limits.monthlyCoachRuns);
  if (limits.monthlyCoachRuns !== null && claimed === null) {
    throw new LimitError(limits.source, "studio and builder runs");
  }
}
