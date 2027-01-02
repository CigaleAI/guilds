import { existsSync, statSync } from "node:fs";
import { agentLogins, agentRuntime, type RuntimeAccess } from "../access/runtime.js";
import type { ModelCredentialsProvider } from "../llm/credentials.js";
import { resolveAgentConfig } from "../agents/config.js";
import { AgentValidationError, validateAgentConfig } from "../agents/validation.js";
import { agentActor } from "../artifacts/actors.js";
import { ArtifactError } from "../artifacts/errors.js";
import { harnessKeepsOwnPrompt } from "../coding/harnesses.js";
import { repositoryPromptCaps, runToolNaming } from "../coding/repository-prompt.js";
import { stateRepositories, type PickedRepository } from "../coding/repositories.js";
import {
  modelSourceOf,
  type AgentConfig,
  type ResolvedAgentConfig,
  type RunObjectiveContext,
  type RunPromptSource,
} from "../db/schema/index.js";
import { ARTIFACT_TOOLS, FILE_TOOLS, NOTE_TOOLS, SCHEDULE_TOOLS } from "../seed/catalog.js";
import { listAgents, type AgentRow } from "../db/agents.js";
import { listGroupMessages, type GroupMessageRow } from "../db/group-chat.js";
import { listObjectiveActivity } from "../db/objective-activity.js";
import { listActiveObjectivesFor, listBriefEntries, listObjectivesByIds, type ObjectiveRow } from "../db/objectives.js";
import { listAgentOpenRequests } from "../db/operator-requests.js";
import { bindQuery, type BoundQuery, type Queryable } from "../db/pg.js";
import type { GroupRouter } from "../groupchat/router.js";
import type { JsonObject } from "../lib/json.js";
import { McpDisconnectedError } from "../mcp/errors.js";
import type { McpPool } from "../mcp/pool.js";
import { memoryTextVersion, readMemory } from "../memory/index.js";
import { NotesError } from "../notes/errors.js";
import type { NotesStore } from "../notes/store.js";
import {
  PromptError,
  composeSystemPrompt,
  connectorGuidance,
  hydratePrompts,
  hydrateStanding,
  standingForCapabilities,
  type ToolNaming,
} from "../prompts/index.js";
import type { ObjectiveReading } from "../objectives/format.js";
import {
  linkedObjectiveIds,
  objectivesSection,
  PROMPT_ACTIVITY_ENTRIES,
  STATE_OBJECTIVES_MAX,
  type ObjectivesSection,
} from "../objectives/prompt.js";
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
import { agentPrompt, expandPromptText, promptSnapshot } from "../artifacts/prompt.js";
import type { ArtifactStore } from "../artifacts/store.js";
import { toolArtifacts, type ToolArtifacts } from "../toolbox/artifacts.js";

/** The artifact functions a generation calls: its tools', and the reads of its prompts. */
export type GenerationArtifacts = ToolArtifacts & {
  expandPromptText: BoundQuery<typeof expandPromptText>;
  agentPrompt: BoundQuery<typeof agentPrompt>;
  promptSnapshot: BoundQuery<typeof promptSnapshot>;
  collectionCatalog: BoundQuery<typeof collectionCatalog>;
};

/** The artifact functions a generation calls: its tools', and the reads of its prompts, on `store`. */
export function generationArtifacts(store: ArtifactStore): GenerationArtifacts {
  return {
    ...toolArtifacts(store),
    expandPromptText: bindQuery(store, expandPromptText),
    agentPrompt: bindQuery(store, agentPrompt),
    promptSnapshot: bindQuery(store, promptSnapshot),
    collectionCatalog: bindQuery(store, collectionCatalog),
  };
}

/** The db/ functions a run is prepared through. */
export type RunPreparationDatabase = CodingRepositoriesDatabase & {
  agentRuntime: BoundQuery<typeof agentRuntime>;
  agentLogins: BoundQuery<typeof agentLogins>;
  listAgents: BoundQuery<typeof listAgents>;
  listGroupMessages: BoundQuery<typeof listGroupMessages>;
  listAgentOpenRequests: BoundQuery<typeof listAgentOpenRequests>;
  listActiveObjectivesFor: BoundQuery<typeof listActiveObjectivesFor>;
  listObjectivesByIds: BoundQuery<typeof listObjectivesByIds>;
  listBriefEntries: BoundQuery<typeof listBriefEntries>;
  listObjectiveActivity: BoundQuery<typeof listObjectiveActivity>;
};

/** The db/ functions a run is prepared through, on `db`. */
export function runPreparationDatabase(db: Queryable): RunPreparationDatabase {
  return {
    agentRuntime: bindQuery(db, agentRuntime),
    agentLogins: bindQuery(db, agentLogins),
    ...codingRepositoriesDatabase(db),
    listAgents: bindQuery(db, listAgents),
    listGroupMessages: bindQuery(db, listGroupMessages),
    listAgentOpenRequests: bindQuery(db, listAgentOpenRequests),
    listActiveObjectivesFor: bindQuery(db, listActiveObjectivesFor),
    listObjectivesByIds: bindQuery(db, listObjectivesByIds),
    listBriefEntries: bindQuery(db, listBriefEntries),
    listObjectiveActivity: bindQuery(db, listObjectiveActivity),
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
  objectives: boolean;
  harness: boolean;
  harnessRules: boolean;
  repositories: boolean;
  readOnlyRepositories: boolean;
  writableRepositories: boolean;
  pullRequestTool: string | null;
  toolNaming: ToolNaming;
};

/**
 * What the standing prompt of a run with `offer` tells an agent with `config`, which works in
 * `repositories`: an agent with repositories also reads how it works in them, which of them it
 * only reads, and the tool its run offers that opens the pull requests of the others; one on a
 * harness that keeps its own system prompt reads that the prompt comes beside it, as rules.
 */
/** A run's Guidelines, Prompt, and Memory, with the Memory's version when the artifact store keeps it. */
type PromptTexts = [string, string, string, number | null];

function promptCapabilities(config: AgentConfig, offer: RunOffer, repositories: PickedRepository[]): PromptCapabilities {
  const { tools } = offer;
  const memory = config.memory;
  const offers = (names: readonly string[]) => names.some((name) => tools.includes(name));
  const harness = modelSourceOf(config).kind === "subscription";
  const scripts = config.scripting && offers(SCRIPT_TOOLS);
  return {
    ...repositoryPromptCaps({ harness, scripts, repositories, mcp: offer.mcp }),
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
    objectives: tools.includes("objective_get"),
    harnessRules: harness && config.harness !== null && harnessKeepsOwnPrompt(config.harness),
    toolNaming: runToolNaming(config),
  };
}

function isDir(value: string): boolean {
  return Boolean(value) && existsSync(value) && statSync(value).isDirectory();
}

/** The objectives a run that reads them is given: the active ones State lists, and the section of those it is about. */
type RunObjectivesGiven = { active: ObjectiveRow[] | null; section: string | null; context: RunObjectiveContext[]; briefFiles?: string[] };

/** The run objectives are gathered for: whether it reads them, the chat it sees, and the messages it is delivered. */
type ObjectivesAsked = { reads: boolean; rows: readonly GroupMessageRow[]; group: GroupRunInput | null };

/** What a group run is prepared from: the snapshot it sees, and the seqs of the messages it must consider. */
export type GroupRunInput = { throughSeq: number; addressedSeqs: number[] };

/**
 * Prepares runs: an agent's config and access checked, its prompts read, and the system prompt
 * composed with the guild's state as the run starts from it.
 */
export class RunPreparation {
  constructor(private readonly services: RunPreparationServices) {}

  /** Resolve the wake-up text with the same permissions and embed limits as this agent's Prompt. */
  async routineInstruction(agent: AgentRow, text: string): Promise<string> {
    const { artifacts } = this.services;
    if (!artifacts || !agent.org_id) return text;
    return artifacts.expandPromptText(agent, text);
  }

  /**
   * A run of the agent about to be created, on `instanceId` (its primary by default). A group
   * run sees the chat through `group.throughSeq`, and its history leaves out what its opening
   * message carries; any other run sees all of the chat.
   */
  async prepare(agentId: string, group: GroupRunInput | null, instanceId?: string): Promise<PreparedRun> {
    const { db, scripts, groupRouter } = this.services;
    const agent = await this.services.generations.runnableAgent(agentId, instanceId);
    const { config, access } = await this.agentAccess(agent);
    const members = await db.listAgents(agent.guild_id);
    const [rawStanding, prompt, memory, memoryVersion] = await this.prompts(agent);
    // The standing prompt describes what a direct run offers; its schedule part says which runs set schedules.
    const offer = runOffer(config, access, "direct");
    const repositories = config.repositories.length ? (await loadAgentRepositories(db, agent)).repositories : [];
    const caps = promptCapabilities(config, offer, repositories);
    const standing = standingForCapabilities(rawStanding, caps);
    const { throughSeq, ...addressed } = group ?? { throughSeq: null };
    const historyRows = await db.listGroupMessages(agent.guild_id, { throughSeq });
    const router = await groupRouter.forOrg?.(agent.org_id ?? "") ?? groupRouter;
    const history = await router.history({
      rows: historyRows,
      agentName: agent.name,
      agentFocus: agent.focus,
      ...addressed,
    });
    await this.prepareHome(agent);
    const objectives = await this.objectives(agent, { reads: caps.objectives, rows: historyRows, group });
    const state = this.runState(agent, {
      members,
      operators: agent.guild_operators,
      historyRows: history.rows,
      requests: await db.listAgentOpenRequests(agent.id),
      guildAbout: agent.guild_about,
      guildDescription: agent.guild_description,
      collections: await this.collections(agent),
      secrets: access.secrets,
      scripts: caps.scripts ? await scripts.catalog(agent.id) : [],
      maxToolCalls: config.max_tool_calls,
      connectors: await this.connectorState(agent),
      repositories: caps.repositories ? stateRepositories(repositories, agent.instance_id) : null,
      objectives: objectives.active,
    });
    const additions = {
      guidance: connectorGuidance(offer.mcp.map((group) => String(group.slug))),
      objectives: objectives.section,
    };
    return {
      agent,
      config,
      access,
      members,
      historyRows,
      standing,
      system: composeSystemPrompt(standing, prompt, state, memory, caps, additions),
      objectiveContext: objectives.context,
      ...(objectives.briefFiles ? { briefFiles: objectives.briefFiles } : {}),
      prompt,
      memory,
      memoryVersion,
      scripts: caps.scripts ? await scripts.snapshot(agent.id) : [],
      promptSource: await this.promptSource(agent),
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
   * The agent's Guidelines, Prompt, and Memory: from the artifact store when the box has
   * one, with the Prompt's embeds inlined as the agent may read them, else from its notes folder.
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
    let prompt: string | null;
    try {
      [system, prompt] = hydratePrompts(agentDir, {
        systemPath: notes.systemPath(),
        includePrompt: true,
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
    if (prompt === null) {
      throw new RunRequestError(422, "prompt is required");
    }
    const memory = readMemory(agentDir);
    return [system, prompt, memory, memoryTextVersion(memory)];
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
    const prompt = await artifacts.agentPrompt(agent);
    if (!prompt.expanded.ok) {
      throw new RunRequestError(422, prompt.expanded.error);
    }
    // The version of the Memory this prompt shows is the one the run's first write must replace.
    return [system, prompt.expanded.text, prompt.memoryText, prompt.memory?.version ?? 0];
  }

  /** The home of the instance `agent` was loaded as, created when it is missing. */
  private async prepareHome(agent: AgentRow): Promise<void> {
    const workspace = await this.services.machines.workspace(agent.home_machine_id);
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

  /**
   * What the run is given of the guild's objectives. A run that reads objectives gets the active
   * ones for State, one past State's cap when the guild has more, and a group run the section of
   * those its messages are linked to. A run that reads none is given none.
   */
  private async objectives(agent: AgentRow, run: ObjectivesAsked): Promise<RunObjectivesGiven> {
    if (!run.reads) {
      return { active: null, section: null, context: [] };
    }
    const viewer = { id: agent.id, guild_id: agent.guild_id };
    const about = run.group ? await this.objectivesAbout(agent, run.rows, run.group.addressedSeqs) : null;
    return {
      active: await this.services.db.listActiveObjectivesFor(viewer, STATE_OBJECTIVES_MAX + 1),
      section: about?.text ?? null,
      context: about?.context ?? [],
      ...(about?.briefFiles ? { briefFiles: about.briefFiles } : {}),
    };
  }

  /**
   * The `<objectives>` section of a group run: the first objectives the messages it is delivered
   * are linked to, in the order of the messages, each with its brief and its newest activity.
   * Null when none of the messages is linked to an objective.
   */
  private async objectivesAbout(
    agent: AgentRow,
    rows: readonly GroupMessageRow[],
    addressedSeqs: readonly number[],
  ): Promise<ObjectivesSection | null> {
    const { db } = this.services;
    const addressed = new Set(addressedSeqs);
    const ids = linkedObjectiveIds(rows.filter((row) => addressed.has(Number(row.seq))));
    if (ids.length === 0) {
      return null;
    }
    const objectives = await db.listObjectivesByIds(agent.guild_id, ids);
    const readings: ObjectiveReading[] = [];
    for (const id of ids) {
      const objective = objectives.find((row) => row.id === id);
      if (objective) {
        const [brief, activity] = await Promise.all([
          db.listBriefEntries(id),
          db.listObjectiveActivity(id, { before: null, limit: PROMPT_ACTIVITY_ENTRIES }),
        ]);
        readings.push({ objective, brief, activity, activityBefore: null });
      }
    }
    return objectivesSection(readings);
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
   * Where the run's Prompt came from: its version and hash, its display path, and a snapshot of
   * the notes and collections it embeds as the agent may read them.
   */
  private async promptSource(agent: AgentRow): Promise<RunPromptSource | null> {
    const { artifacts } = this.services;
    if (!artifacts || !agent.org_id) {
      return null;
    }
    return artifacts.promptSnapshot(agent);
  }
}
