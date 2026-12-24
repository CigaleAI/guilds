import { existsSync, statSync } from "node:fs";
import { agentLogins, agentRuntime, type RuntimeAccess } from "../access/runtime.js";
import type { ModelCredentialsProvider } from "../llm/credentials.js";
import { resolveAgentConfig } from "../agents/config.js";
import { AgentValidationError, validateAgentConfig } from "../agents/validation.js";
import { agentActor } from "../artifacts/actors.js";
import { ArtifactError } from "../artifacts/errors.js";
import { HARNESS_MCP_TOOL_PREFIX, harnessKeepsOwnPrompt } from "../coding/harnesses.js";
import { pullRequestToolOf } from "../coding/git.js";
import { stateRepositories, type PickedRepository } from "../coding/repositories.js";
import { modelSourceOf, type AgentConfig, type ResolvedAgentConfig, type RunTaskSource } from "../db/schema/index.js";
import { ARTIFACT_TOOLS, FILE_TOOLS, NOTE_TOOLS, SCHEDULE_TOOLS } from "../seed/catalog.js";
import { listAgents, type AgentRow } from "../db/agents.js";
import { listGroupMessages } from "../db/group-chat.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import type { GroupRouter } from "../groupchat/router.js";
import type { JsonObject } from "../lib/json.js";
import { McpDisconnectedError } from "../mcp/errors.js";
import type { McpPool } from "../mcp/pool.js";
import { memoryTextVersion, readMemory } from "../memory/index.js";
import { NotesError } from "../notes/errors.js";
import type { NotesStore } from "../notes/store.js";
import {
  OWN_TOOL_NAMES,
  PromptError,
  composeSystemPrompt,
  connectorGuidance,
  hydratePrompts,
  hydrateStanding,
  standingForCapabilities,
  type ToolNaming,
} from "../prompts/index.js";
import type { Scripts } from "../scripts/catalog.js";
import { collectRunState, type RunState, type RunStateInputs } from "../state/index.js";
import { SCRIPT_TOOLS } from "../toolbox/script.js";
import { serializeHistoryDecision } from "../typesafe/group.js";
import type { ActiveGenerations } from "./active-generations.js";
import { codingRepositoriesDatabase, loadAgentRepositories, type CodingRepositoriesDatabase } from "../coding/agent-repositories.js";
import { RunRequestError } from "./errors.js";
import type { AgentMachines } from "./machines.js";
import { runOffer, type PreparedRun, type RunOffer } from "./snapshot.js";
import { collectionCatalog, type CatalogCollection } from "../artifacts/collections.js";
import { agentTask, expandTaskText, taskSnapshot } from "../artifacts/task.js";
import type { ArtifactStore } from "../artifacts/store.js";
import { toolArtifacts, type ToolArtifacts } from "../toolbox/artifacts.js";

/** The artifact functions a generation calls: its tools', and the reads of its prompts. */
export type GenerationArtifacts = ToolArtifacts & {
  expandTaskText: BoundQuery<typeof expandTaskText>;
  agentTask: BoundQuery<typeof agentTask>;
  taskSnapshot: BoundQuery<typeof taskSnapshot>;
  collectionCatalog: BoundQuery<typeof collectionCatalog>;
};

/** The artifact functions a generation calls: its tools', and the reads of its prompts, on `store`. */
export function generationArtifacts(store: ArtifactStore): GenerationArtifacts {
  return {
    ...toolArtifacts(store),
    expandTaskText: bindQuery(store, expandTaskText),
    agentTask: bindQuery(store, agentTask),
    taskSnapshot: bindQuery(store, taskSnapshot),
    collectionCatalog: bindQuery(store, collectionCatalog),
  };
}

/** The db/ functions a run is prepared through. */
export type RunPreparationDatabase = CodingRepositoriesDatabase & {
  agentRuntime: BoundQuery<typeof agentRuntime>;
  agentLogins: BoundQuery<typeof agentLogins>;
  listAgents: BoundQuery<typeof listAgents>;
  listGroupMessages: BoundQuery<typeof listGroupMessages>;
};

/** The db/ functions a run is prepared through, on `db`. */
export function runPreparationDatabase(db: Queryable): RunPreparationDatabase {
  return {
    agentRuntime: bindQuery(db, agentRuntime),
    agentLogins: bindQuery(db, agentLogins),
    ...codingRepositoriesDatabase(db),
    listAgents: bindQuery(db, listAgents),
    listGroupMessages: bindQuery(db, listGroupMessages),
  };
}

/**
 * The connector pool generation calls connection tools, lists their tools, and reads connector
 * State through; `callTool` reads a call's connection and connector through its `database`.
 */
export type ConnectorPool = Pick<McpPool, "call" | "database" | "syncTools" | "state">;

/** What runs are prepared with, built once by the loop. */
export type RunPreparationServices = {
  db: RunPreparationDatabase;
  notes: NotesStore;
  artifacts: GenerationArtifacts | null;
  mcp: ConnectorPool;
  scripts: Scripts;
  groupRouter: GroupRouter;
  credentials?: ModelCredentialsProvider;
  generations: ActiveGenerations;
  machines: AgentMachines;
};

/** The parts of the standing prompt a run's agent can use, from its config and the tools its run offers. */
export type PromptCapabilities = {
  scripts: boolean;
  notes: boolean;
  files: boolean;
  browser: boolean;
  browserOptimized: boolean;
  memory: boolean;
  memoryWrite: boolean;
  tools: boolean;
  artifacts: boolean;
  groupPost: boolean;
  schedules: boolean;
  issues: boolean;
  harness: boolean;
  harnessRules: boolean;
  repositories: boolean;
  readOnlyRepositories: boolean;
  writableRepositories: boolean;
  pullRequestTool: string | null;
  toolNaming: ToolNaming;
};

/**
 * How a run of an agent with `config` names its tools to its model: under the MCP prefix of the
 * harness that runs a subscription agent's turns, else by their own names.
 */
export function runToolNaming(config: Pick<AgentConfig, "model" | "harness">): ToolNaming {
  const harness = config.harness;
  if (modelSourceOf(config).kind === "key" || harness === null) {
    return OWN_TOOL_NAMES;
  }
  return { prefix: HARNESS_MCP_TOOL_PREFIX[harness] };
}

/**
 * What the standing prompt of a run with `offer` tells an agent with `config`, which works in
 * `repositories`: an agent with repositories also reads how it works in them, which of them it
 * only reads, and the tool its run offers that opens the pull requests of the others; one on a
 * harness that keeps its own system prompt reads that the prompt comes beside it, as rules.
 */
/** A run's standing prompt, Task, and Memory, with the Memory's version when the artifact store keeps it. */
type PromptTexts = [string, string, string, number | null];

function promptCapabilities(config: AgentConfig, offer: RunOffer, repositories: PickedRepository[]): PromptCapabilities {
  const { tools } = offer;
  const memory = config.memory;
  const offers = (names: readonly string[]) => names.some((name) => tools.includes(name));
  const harness = modelSourceOf(config).kind === "subscription";
  const worksInRepositories = repositories.length > 0;
  const writable = repositories.filter((repository) => !repository.read_only);
  return {
    scripts: config.scripting && offers(SCRIPT_TOOLS),
    notes: offers(NOTE_TOOLS),
    files: offers(FILE_TOOLS),
    browser: Boolean(config.browser),
    browserOptimized: tools.includes("browse"),
    memory,
    memoryWrite: memory && tools.includes("memory_write"),
    tools: tools.length > 0,
    artifacts: offers(ARTIFACT_TOOLS),
    groupPost: tools.includes("group_post"),
    schedules: offers(SCHEDULE_TOOLS),
    issues: tools.includes("report_issue"),
    harness,
    harnessRules: harness && config.harness !== null && harnessKeepsOwnPrompt(config.harness),
    repositories: worksInRepositories,
    readOnlyRepositories: worksInRepositories && writable.length < repositories.length,
    writableRepositories: worksInRepositories && writable.length > 0,
    pullRequestTool: worksInRepositories ? pullRequestToolOf(writable, offer.mcp) : null,
    toolNaming: runToolNaming(config),
  };
}

function isDir(value: string): boolean {
  return Boolean(value) && existsSync(value) && statSync(value).isDirectory();
}

/**
 * Prepares runs: an agent's config and access checked, its prompts read, and the system prompt
 * composed with the guild's state as the run starts from it.
 */
export class RunPreparation {
  constructor(private readonly services: RunPreparationServices) {}

  /** Resolve the wake-up text with the same permissions and embed limits as this agent's Task. */
  async routineInstruction(agent: AgentRow, text: string): Promise<string> {
    const { artifacts } = this.services;
    if (!artifacts || !agent.org_id) return text;
    return artifacts.expandTaskText(agent, text);
  }

  /**
   * A run of the agent about to be created, on `instanceId` (its primary by default). A group
   * run sees the chat through `throughSeq`; any other run sees all of it.
   */
  async prepare(
    agentId: string,
    throughSeq: number | null,
    deliveredThrough?: number,
    instanceId?: string,
  ): Promise<PreparedRun> {
    const { db, scripts, groupRouter } = this.services;
    const agent = await this.services.generations.runnableAgent(agentId, instanceId);
    const { config, access } = await this.agentAccess(agent);
    const members = await db.listAgents(agent.guild_id);
    const [rawStanding, task, memory, memoryVersion] = await this.prompts(agent);
    // The standing prompt describes what a direct run offers; its schedule part says which runs set schedules.
    const offer = runOffer(config, access, "direct");
    const repositories = config.repositories.length ? (await loadAgentRepositories(db, agent)).repositories : [];
    const caps = promptCapabilities(config, offer, repositories);
    const standing = standingForCapabilities(rawStanding, caps);
    const historyRows = await db.listGroupMessages(agent.guild_id, { throughSeq });
    const router = await groupRouter.forOrg?.(agent.org_id ?? "") ?? groupRouter;
    const history = await router.history({
      rows: historyRows,
      agentName: agent.name,
      agentFocus: agent.focus,
      ...(deliveredThrough !== undefined ? { deliveredThrough } : {}),
    });
    await this.prepareHome(agent);
    const state = this.runState(agent, {
      members,
      operators: agent.guild_operators,
      historyRows: history.rows,
      guildAbout: agent.guild_about,
      guildDescription: agent.guild_description,
      collections: await this.collections(agent),
      secrets: access.secrets,
      scripts: caps.scripts ? await scripts.catalog(agent.id) : [],
      maxToolCalls: config.max_tool_calls,
      connectors: await this.connectorState(agent),
      repositories: caps.repositories ? stateRepositories(repositories, agent.instance_id) : null,
    });
    return {
      agent,
      config,
      access,
      members,
      historyRows,
      standing,
      system: composeSystemPrompt(standing, task, state, memory, caps, connectorGuidance(offer.mcp.map((group) => String(group.slug)))),
      task,
      memory,
      memoryVersion,
      scripts: caps.scripts ? await scripts.snapshot(agent.id) : [],
      taskSource: await this.taskSource(agent),
      typesafe: history.source === "limit" ? null : { history: serializeHistoryDecision(history) },
    };
  }

  /**
   * The agent's validated config, resolved against its guild, and the tools, secrets, and
   * connections it is granted; 422 when either fails.
   */
  private async agentAccess(agent: AgentRow): Promise<{ config: ResolvedAgentConfig; access: RuntimeAccess }> {
    try {
      const config = resolveAgentConfig(validateAgentConfig(agent.config), agent.guild_keep_tool_result_generations);
      const access = await this.services.db.agentRuntime(agent, this.services.mcp);
      if (config.browser_optimized) {
        const key = await this.services.credentials?.systemOneKey?.(agent.org_id ?? "");
        if (key !== undefined) return { config, access: { ...access, systemOneAvailable: Boolean(key) } };
      }
      return { config, access };
    } catch (error) {
      if (error instanceof AgentValidationError || error instanceof McpDisconnectedError) {
        throw new RunRequestError(422, error.message);
      }
      throw error;
    }
  }

  /**
   * The agent's standing prompt, task, and memory: from the artifact store when the box has
   * one, with the task's embeds inlined as the agent may read them, else from its notes folder.
   */
  async prompts(agent: AgentRow): Promise<PromptTexts> {
    const { artifacts, notes } = this.services;
    if (artifacts && agent.org_id) {
      return this.storedPrompts(artifacts, agent);
    }
    const agentDir = notes.agentDir(agent.org_slug, agent.guild_name, agent.name);
    if (!isDir(agentDir)) {
      throw new RunRequestError(422, "agent folder not found");
    }
    let system: string;
    let task: string | null;
    try {
      [system, task] = hydratePrompts(agentDir, {
        systemPath: notes.systemPath(),
        includeTask: true,
        notes,
        orgSlug: agent.org_slug,
        guildName: agent.guild_name,
        agentName: agent.name,
        agentId: agent.id,
        instanceId: agent.instance_id,
      });
    } catch (error) {
      if (error instanceof PromptError || error instanceof NotesError) {
        throw new RunRequestError(422, error.message);
      }
      throw error;
    }
    if (task === null) {
      throw new RunRequestError(422, "task prompt is required");
    }
    const memory = readMemory(agentDir);
    return [system, task, memory, memoryTextVersion(memory)];
  }

  private async storedPrompts(artifacts: GenerationArtifacts, agent: AgentRow): Promise<PromptTexts> {
    let system: string;
    try {
      system = hydrateStanding({
        systemPath: this.services.notes.systemPath(),
        agentName: agent.name,
        agentId: agent.id,
        instanceId: agent.instance_id,
      });
    } catch (error) {
      if (error instanceof PromptError) {
        throw new RunRequestError(422, error.message);
      }
      throw error;
    }
    const task = await artifacts.agentTask(agent);
    if (!task.expanded.ok) {
      throw new RunRequestError(422, task.expanded.error);
    }
    // The version of the Memory this prompt shows is the one the run's first write must replace.
    return [system, task.expanded.text, task.memoryText, task.memory?.version ?? 0];
  }

  /** The agent's home on its machine, created when it is missing. */
  private async prepareHome(agent: AgentRow): Promise<void> {
    const workspace = await this.services.machines.workspace(agent.machine_id);
    await workspace.prepare(agent.instance_id, agent.config.browser);
  }

  /** The collections the agent can read; none when the box keeps no artifacts or the store refuses. */
  private async collections(agent: AgentRow): Promise<CatalogCollection[]> {
    const { artifacts } = this.services;
    if (!artifacts || !agent.org_id) {
      return [];
    }
    const actor = agentActor({ orgId: agent.org_id, guildId: agent.guild_id, agentId: agent.id, agentName: agent.name });
    try {
      return await artifacts.collectionCatalog(actor);
    } catch (error) {
      if (error instanceof ArtifactError) {
        return [];
      }
      throw error;
    }
  }

  private async connectorState(agent: AgentRow): Promise<JsonObject> {
    const { mcp, db } = this.services;
    return mcp.state(await db.agentLogins(agent));
  }

  /** The guild's state as the run's system prompt shows it; a notes folder it cannot read is a 422. */
  private runState(agent: AgentRow, inputs: RunStateInputs): RunState {
    try {
      return collectRunState(
        this.services.artifacts ? null : this.services.notes,
        agent.org_slug,
        agent.guild_name,
        agent.name,
        inputs,
      );
    } catch (error) {
      if (error instanceof NotesError) {
        throw new RunRequestError(422, error.message);
      }
      throw error;
    }
  }

  /**
   * Where the run's task came from: its version and hash, its display path, and a snapshot of
   * the notes and collections it embeds as the agent may read them.
   */
  private async taskSource(agent: AgentRow): Promise<RunTaskSource | null> {
    const { artifacts } = this.services;
    if (!artifacts || !agent.org_id) {
      return null;
    }
    return artifacts.taskSnapshot(agent);
  }
}
