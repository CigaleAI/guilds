import { harnessLabel, isHarness } from "../../agent/harness";
import type { Harness, ModelSource } from "../../../api/types/agents";
import type { RecipeFinding } from "../../../api/types/recipes";
import { isStringList } from "../../../api/wire";
import {
  asArray,
  asObject,
  enabledKeys,
  plural,
  reviewLabel,
  type AuthorDraft,
  type ConnectionDraft,
  type CreatedAgentDraft,
  type OverlayRoutine,
  type RecipeDraft,
  type RoleDraft,
  type ScriptDraft,
} from "./recipeDraft";
import type { RecipePlan } from "./planModel";
import {
  routineView,
  routinesForRole,
  scheduleCadence,
  type PlanRoutine,
  type RoutineView,
} from "./planRoutines";
import { connectionTools, roleUsesConnection } from "./planConnectors";
import { operatorActions, type OperatorActions } from "./designSystems";
import { roleFindings, type RoleFindings } from "./planFindings";

/** One agent the plan shows. */
export type PlanAgent = {
  role: string;
  name: string;
  focus: string;
  model: string;
  avatar_shape: string;
  avatar_color: string;
  browser: boolean;
  /** A subscription role's agent runs every turn on its harness; any other role's on a model. */
  model_source: ModelSource;
  /** The harness a subscription agent runs; null for an agent on a key. */
  harness: Harness | null;
  /** The repositories the role lists in its config, by name; none when it lists none. */
  repositories: string[];
  browserInstructions: string;
  prompt: string;
  promptAuthor: AuthorDraft | null;
  browserAuthor: AuthorDraft | null;
  nativeTools: string[];
  scripts: readonly ScriptDraft[];
  routines: PlanRoutine[];
};

/** One script the plan shows, with the role that owns it. */
export type PlanScript = {
  role: string;
  name: string;
  description: string;
  author: AuthorDraft | null;
  source: string;
};

function promptBody(role: RoleDraft): string {
  return role.prompt?.body || "";
}

function promptAuthor(role: RoleDraft): AuthorDraft | null {
  return role.prompt?.author || null;
}

function rolesFromCreatedAgents(
  agents: readonly CreatedAgentDraft[],
  overlayRoutines: readonly OverlayRoutine[],
): RoleDraft[] {
  return agents.map((agent) => ({
    role: agent.role,
    name_suggestion: agent.name,
    focus: agent.focus || "",
    config: { model: agent.model, browser: agent.browser },
    prompt: { body: agent.prompt || "", embeds: [], author: null },
    native_tools: Object.fromEntries(asArray(agent.native_tools).map((name) => [name, true])),
    scripts: [],
    schedules: overlayRoutines.filter((item) => item.role === agent.role),
    browser: { required: Boolean(agent.browser), instructions: "", author: null },
  }));
}

/** The roles the plan shows: the recipe's, or the apply plan's agents when the recipe has none. */
export function planRoles(
  doc: RecipeDraft,
  createdAgents: readonly CreatedAgentDraft[],
  overlayRoutines: readonly OverlayRoutine[],
): readonly RoleDraft[] {
  const roles = asArray(doc.roles);
  if (roles.length || !createdAgents.length) return roles;
  return rolesFromCreatedAgents(createdAgents, overlayRoutines);
}

/** Whether the role runs on a subscription, as the server reads it: a known harness and no model. */
export function roleModelSource(role: RoleDraft): ModelSource {
  return roleHarness(role) === null ? "key" : "subscription";
}

/** The harness a subscription role runs: a known one, on a role without a model; null for any other role. */
function roleHarness(role: RoleDraft): Harness | null {
  const config = asObject(role.config);
  return isHarness(config.harness) && !config.model ? config.harness : null;
}

/** The repositories a role lists in its config, by name; none when it lists none, or not as a list of names. */
function roleRepositories(role: RoleDraft): string[] {
  const listed = asObject(role.config).repositories;
  return isStringList(listed) ? listed : [];
}

export function planAgent(
  role: RoleDraft,
  doc: RecipeDraft,
  overlayRoutines: readonly OverlayRoutine[],
): PlanAgent {
  const config = asObject(role.config);
  const browser = asObject(role.browser);
  const model = config.model;
  return {
    role: role.role ?? "",
    name: role.name_suggestion || role.role || "",
    focus: role.focus || "",
    model: model ? String(model) : "",
    avatar_shape: role.avatar_shape || "teardrop",
    avatar_color: role.avatar_color || "#7c5cff",
    browser: Boolean(browser.required || config.browser),
    model_source: roleModelSource(role),
    harness: roleHarness(role),
    repositories: roleRepositories(role),
    browserInstructions: browser.instructions || "",
    prompt: promptBody(role),
    promptAuthor: promptAuthor(role),
    browserAuthor: browser.author || null,
    nativeTools: enabledKeys(role.native_tools),
    scripts: asArray(role.scripts),
    routines: routinesForRole(role, doc, overlayRoutines),
  };
}

/** The size badge of a prompt: "<n> chars" of its trimmed text, or "empty". */
export function promptBadge(text: string | null | undefined): string {
  const chars = String(text || "").trim().length;
  return chars ? `${chars} chars` : "empty";
}

/** The connectors a role uses. */
export function agentConnectors(
  plan: Pick<RecipePlan, "connections">,
  role: string,
): ConnectionDraft[] {
  return plan.connections.filter((item) => roleUsesConnection(item, role));
}

/** The three metric pills of an agent: connectors, routines, and tools. */
export type AgentMetrics = {
  connectors: {
    count: number;
    label: string;
    empty: boolean;
    entries: Array<{ server: string; detail: string }>;
  };
  routines: {
    count: number;
    label: string;
    empty: boolean;
    warning: string | null;
    entries: Array<{ key: string; cadence: string; description: string }>;
  };
  tools: {
    count: number;
    label: string;
    empty: boolean;
    nativeTools: string[];
  };
};

/** An agent's metric pills from its connectors and its routine advice. */
export function agentMetrics(
  agent: PlanAgent,
  connectors: readonly ConnectionDraft[],
  routineFinding: RecipeFinding | null,
): AgentMetrics {
  const toolCount = agent.nativeTools.length;
  return {
    connectors: {
      count: connectors.length,
      label: plural(connectors.length, "connector"),
      empty: connectors.length === 0,
      entries: connectors.map((item) => {
        const tools = connectionTools(item, agent.role);
        const toolText = tools.length ? ` · tools: ${tools.join(", ")}` : "";
        return {
          server: item.server ?? "",
          detail: `${[item.auth || "oauth", item.recommended_scope || "guild"].join(" · ")}${toolText}`,
        };
      }),
    },
    routines: {
      count: agent.routines.length,
      label: plural(agent.routines.length, "routine"),
      empty: agent.routines.length === 0,
      warning: routineFinding ? routineFinding.message : null,
      entries: agent.routines.map((item) => ({
        key: item.key,
        cadence: scheduleCadence(item.window, item.cron),
        description: item.description,
      })),
    },
    tools: {
      count: toolCount,
      label: plural(toolCount, "tool"),
      empty: toolCount === 0,
      nativeTools: agent.nativeTools,
    },
  };
}

/** Something an agent can do beyond chat, as its card lists it. */
export type AgentCapability = {
  id: "browser" | "subscription";
  label: string;
  /** The lines shown on hover: the browser login step and its notes, or which harness runs every turn. */
  hint: string[];
  reviewer: string | null;
};

/** An agent's capabilities: its browser with the login step apply needs, and its subscription's harness. */
export function agentCapabilities(
  agent: PlanAgent,
  operator: OperatorActions | null,
): AgentCapability[] {
  const capabilities: AgentCapability[] = [];
  if (operator?.browser) {
    capabilities.push({
      id: "browser",
      label: "Browser",
      hint: [operator.browser.instructions, ...operator.browser.notes],
      reviewer: operator.browser.reviewer,
    });
  }
  if (agent.harness !== null) {
    const name = harnessLabel(agent.harness);
    capabilities.push({
      id: "subscription",
      label: `Subscription · ${name}`,
      hint: [`Every turn runs on ${name}, on your own subscription.`],
      reviewer: null,
    });
  }
  return capabilities;
}

/** Everything an agent's card shows besides the agent itself. */
export type AgentCard = {
  connectors: ConnectionDraft[];
  findings: RoleFindings;
  metrics: AgentMetrics;
  capabilities: AgentCapability[];
  prompt: { text: string; badge: string; reviewer: string | null };
  routines: RoutineView[];
  operator: OperatorActions | null;
  scripts: Array<{ name: string; source: string; reviewer: string | null }>;
};

/** An agent's card: its connectors, findings, metric pills, capabilities, standing prompt, routines, operator steps, and scripts. */
export function agentCard(
  agent: PlanAgent,
  plan: RecipePlan,
  findings: readonly RecipeFinding[] | null | undefined,
): AgentCard {
  const connectors = agentConnectors(plan, agent.role);
  const attached = roleFindings(findings, agent.role);
  const text = String(agent.prompt || "").trim();
  const operator = operatorActions(agent, plan);
  return {
    connectors,
    findings: attached,
    metrics: agentMetrics(agent, connectors, attached.routine),
    capabilities: agentCapabilities(agent, operator),
    prompt: { text, badge: promptBadge(text), reviewer: reviewLabel(agent.promptAuthor) },
    routines: agent.routines.map(routineView),
    operator,
    scripts: agent.scripts.map((script) => ({
      name: script.name ?? "",
      source: script.source || "",
      reviewer: reviewLabel(script.author),
    })),
  };
}
