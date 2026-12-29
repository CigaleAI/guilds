import { resolveTarget } from "../policy/targets.js";
import { lockAgentPlacement } from "../db/machines.js";
import type { ActiveGenerations } from "../generation/active-generations.js";
import { listInstances, type InstanceRow } from "../db/instances.js";
import type { AddedInstance, InstanceLifecycle, LoginCopy } from "../generation/instance-lifecycle.js";
import type { DatabaseError } from "pg";
import type { ArtifactActor } from "../artifacts/types.js";
import type { ArtifactStore } from "../artifacts/store.js";
import { ensureAgentRows } from "../artifacts/memory.js";
import {
  brokenTaskEmbeds,
  hashTaskContent,
  resolveTaskContent,
  taskDisplayPath,
  writeAgentTask,
} from "../artifacts/task.js";
import {
  deleteAgent as deleteAgentRow,
  getAgent,
  guildHasOperatorNamed,
  insertAgent,
  listAgents,
  updateAgentConfig,
  type AgentConfigPatch,
  type AgentPlacement,
  type AgentRow,
  type NewAgent,
} from "../db/agents.js";
import { recordConfigChange, type ConfigChange } from "../db/config-changes.js";
import { GuildNameTaken, RowMissing } from "../db/errors.js";
import { recordFileChange } from "../db/file-changes.js";
import { getGuild, type GuildRow } from "../db/guilds.js";
import { isUniqueViolation, type Queryable, withTransaction } from "../db/pg.js";
import { modelSourceOf, type AgentConfig } from "../db/schema/index.js";
import { codingRepositoriesDatabase, loadUsableRepositories, type RepositoryPlace } from "../coding/agent-repositories.js";
import type { GenerationLoop } from "../generation/index.js";
import type { AgentMachines } from "../generation/machines.js";
import { requireAdministeredGuild } from "../guilds/access.js";
import { assertGuildAgentRoom } from "../guilds/service.js";
import { integrationState, SYSTEM_ONE } from "../instance/integrations.js";
import { newId } from "../lib/ids.js";
import { assertModelConnected, type ModelCredentialsProvider } from "../llm/credentials.js";
import { agentNeedsOf } from "../machines/index.js";
import { freeSlot, placeAgent, placementMachine, type Placement } from "../machines/placement.js";
import type { NotesStore } from "../notes/store.js";
import {
  assertCanCreateAgent,
  instancesPerAgent,
  assertCanEnableBrowser,
  assertCanAddSubscriptionAgent,
  countsAsSubscriptionAgent,
  executionLimits,
  type OrgPolicy,
} from "../policy/index.js";
import { AgentError } from "./errors.js";
import {
  AgentValidationError,
  assertSubscriptionAgent,
  assertUsableRepositories,
  validateAgentConfig,
  validateAgentName,
  validateAvatarColor,
  validateAvatarShape,
  validateFocus,
  validateWakeTriggers,
} from "./validation.js";
import { agentItem, type AgentItem } from "./view.js";

/** What agents are created, changed, moved and deleted through, built once from the app's services. */
export type AgentServices = {
  db: Queryable;
  notes: NotesStore;
  artifacts: ArtifactStore | null;
  policy: OrgPolicy;
  modelCredentials: ModelCredentialsProvider;
  /** The generation loop that runs the agents; absent on a box without one. */
  generation:
    | (Pick<GenerationLoop, "isDeletingGuild" | "isAgentBusy" | "deleteAgent"> & {
        machines: Pick<AgentMachines, "moveAgent" | "agentBrowserChanged">;
        instances?: Pick<InstanceLifecycle, "add" | "remove" | "copyLogins">;
        generations?: Pick<ActiveGenerations, "isInstanceBusy">;
      })
    | null;
};

/** A new agent as it is asked for, before validation. */
export type AgentRequest = {
  name: string;
  focus: string;
  wakeTriggers: string;
  avatarShape: string | undefined;
  avatarColor: string | undefined;
  config: unknown;
  machineId: string | null | undefined;
};

/**
 * A new agent as it is written: its row, the text its task is made from (the task template when
 * the text is blank), and the machine it goes on.
 */
export type AgentDraft = { agent: NewAgent; task: string; placement: AgentPlacement };

/** An agent's settings as a change asks for them, before validation; an undefined profile field stays as it is. */
export type AgentSettingsPatch = {
  config: unknown;
  machineId: string | null | undefined;
  name: string | undefined;
  focus: string | undefined;
  wakeTriggers: string | undefined;
  avatarShape: string | undefined;
  avatarColor: string | undefined;
};

/** An agent's validated config and the profile fields it changes. */
export type AgentSettings = { config: AgentConfig; profile: AgentConfigPatch };

/**
 * Refuses a model on a key whose provider the organisation has not connected; a subscription
 * agent has no model to connect.
 */
async function assertModelSourceConnected(
  services: AgentServices,
  orgId: string,
  config: AgentConfig,
): Promise<void> {
  const source = modelSourceOf(config);
  if (source.kind === "key") {
    await assertModelConnected(services.modelCredentials, orgId, source.model);
  }
}

/**
 * Refuses the agent-optimized browser while the System One key is not on, or while its model's
 * provider is not connected for the organisation.
 */
async function assertBrowserOptimizedReady(
  services: AgentServices,
  orgId: string,
  config: AgentConfig,
): Promise<void> {
  if (!config.browser_optimized || config.browser_model === null) {
    return;
  }
  const key = await services.modelCredentials.systemOneKey?.(orgId);
  if (key === undefined ? integrationState(SYSTEM_ONE) !== "on" : !key) {
    throw new AgentValidationError("the agent-optimized browser needs the System One key under Platform keys");
  }
  await assertModelConnected(services.modelCredentials, orgId, config.browser_model);
}

/**
 * Refuses a reconfigure that turns the agent-optimized browser on, or gives it another browser
 * model, while it is not ready. An edit that leaves both as they were saves whatever the key or
 * the provider has become since.
 */
async function assertBrowserOptimizedChangeReady(
  services: AgentServices,
  orgId: string,
  config: AgentConfig,
  previous: AgentConfig,
): Promise<void> {
  if (previous.browser_optimized === true && previous.browser_model === config.browser_model) {
    return;
  }
  await assertBrowserOptimizedReady(services, orgId, config);
}

/**
 * Refuses an image or video model whose provider is not connected for the organisation; one the
 * agent's `previous` config already holds stays, whatever its provider has become since.
 */
async function assertMediaModelsConnected(
  services: AgentServices,
  orgId: string,
  config: AgentConfig,
  previous?: AgentConfig,
): Promise<void> {
  for (const key of ["image_model", "video_model"] as const) {
    const model = config[key];
    if (model !== null && model !== previous?.[key]) {
      await assertModelConnected(services.modelCredentials, orgId, model, {
        kind: key === "image_model" ? "image" : "video", phase: "check",
      });
    }
  }
}

/**
 * Refuses a config whose repositories name one the agent cannot use; one its `previous` config
 * already lists stays.
 */
async function assertRepositoriesUsable(
  db: Queryable,
  agent: RepositoryPlace,
  config: AgentConfig,
  previous?: AgentConfig,
): Promise<void> {
  if (!config.repositories.length) {
    return;
  }
  const usable = await loadUsableRepositories(codingRepositoriesDatabase(db), agent);
  assertUsableRepositories(config, usable.map((repository) => repository.name), previous);
}

function generationOf(services: AgentServices): NonNullable<AgentServices["generation"]> {
  if (services.generation === null) {
    throw new AgentError(503, "generation is unavailable");
  }
  return services.generation;
}

function isBusy(services: AgentServices, agentId: string): boolean {
  return services.generation?.isAgentBusy(agentId) ?? false;
}

/** A write refused for its name: an operator of the guild holds it, or the database finds another agent's. */
type NameConflict = GuildNameTaken | DatabaseError;

function isNameConflict(error: unknown): error is NameConflict {
  return error instanceof GuildNameTaken || isUniqueViolation(error);
}

/** The 409 a name conflict answers with. */
function nameConflictError(error: NameConflict): AgentError {
  return new AgentError(409, error instanceof GuildNameTaken ? error.message : "agent name already exists");
}

/** The guild's agents as its page lists them, each marked while it generates. */
export async function listGuildAgents(
  services: AgentServices,
  guildId: string,
): Promise<AgentItem[]> {
  return (await listAgents(services.db, guildId)).map((row) =>
    agentItem(row, isBusy(services, row.id)),
  );
}

/** The embeds of each agent's task that no longer resolve, by agent. */
export async function listBrokenTaskEmbeds(
  services: AgentServices,
  guild: GuildRow,
): Promise<Array<{ id: string; broken_embeds: string[] }>> {
  const agents = await listAgents(services.db, guild.id);
  const store = services.artifacts;
  const items = [];
  for (const row of agents) {
    items.push({ id: row.id, broken_embeds: store ? await brokenTaskEmbeds(store, row) : [] });
  }
  return items;
}

/**
 * Adds an agent to its guild, on the machine its placement names or else the organisation's only
 * one, in the lowest free slot there, with its task's creation logged against `actor`. The agent
 * gets its Memory in the artifact store, or its notes folder where there is no store; when that
 * fails, the agent goes again.
 */
export async function addAgent(
  services: Pick<AgentServices, "db" | "notes" | "artifacts"> & Partial<Pick<AgentServices, "policy">>,
  draft: AgentDraft,
  actor: ArtifactActor,
  now: Date,
): Promise<AgentRow> {
  const { db, notes, artifacts } = services;
  const { agent, placement } = draft;
  const task = resolveTaskContent(draft.task, artifacts?.templatesRoot ?? "");
  const guild = await withTransaction(db, async (client) => {
    if (await guildHasOperatorNamed(client, agent.guildId, agent.name)) {
      throw new GuildNameTaken(agent.name, "operator");
    }
    const row = await getGuild(client, agent.guildId);
    if (!row) {
      throw new RowMissing("agent insert failed: guild not found");
    }
    const target = await resolveTarget(client, services.policy?.targets, {
      orgId: row.org_id, guildId: row.id, machineId: placement.machineId, requested: placement.executionTarget,
    }, "write");
    const machine = await placementMachine(client, { orgId: row.org_id, target }, placement.machineId, agentNeedsOf(agent.config));
    const slot = await freeSlot(client, machine, placement.maxAgentsPerMachine ?? undefined);
    const inserted = await insertAgent(
      client,
      { ...agent, task, taskHash: hashTaskContent(task), machineId: machine.id, machineSlot: slot },
      now,
    );
    await recordFileChange(client, actor, {
      orgId: inserted.org_id,
      taskAgentId: agent.agentId,
      displayPath: taskDisplayPath(inserted.org_id, agent.agentId),
      operation: "create",
      version: inserted.task_version,
      createdAt: now,
    });
    return row;
  });
  try {
    if (artifacts) {
      await ensureAgentRows(artifacts, actor, {
        orgId: actor.orgId,
        guildId: agent.guildId,
        agentId: agent.agentId,
      });
    } else {
      await notes.createAgent(guild.org_slug, guild.name, agent.name, draft.task);
    }
  } catch (error) {
    await deleteAgentRow(db, agent.agentId);
    throw error;
  }
  const created = await getAgent(db, agent.agentId);
  if (created === null) {
    throw new Error("agent not found after create");
  }
  return created;
}

/**
 * Creates an agent in the guild: validated, on a model the organisation has connected or on a
 * subscription's harness the box does not turn off, with the agent-optimized browser only while it is ready, with
 * repositories it can use, within its policy's caps and the guild's agent limit, and on the
 * machine the request names or the organisation's only one. Only a guild admin gives it
 * tool-result turns of its own.
 */
export async function createAgent(
  services: AgentServices,
  guild: GuildRow,
  operator: ArtifactActor,
  request: AgentRequest,
): Promise<AgentRow> {
  const { db, policy } = services;
  if (services.generation?.isDeletingGuild(guild.id)) {
    throw new AgentError(409, "guild is being deleted");
  }
  const name = validateAgentName(request.name);
  const focus = validateFocus(request.focus);
  const wakeTriggers = validateWakeTriggers(request.wakeTriggers);
  const avatarShape = validateAvatarShape(request.avatarShape);
  const avatarColor = validateAvatarColor(request.avatarColor);
  const config = validateAgentConfig(request.config);
  assertSubscriptionAgent(config);
  if (config.keep_tool_result_generations !== null) {
    await requireAdministeredGuild(db, guild.id, operator.actorId);
  }
  await assertModelSourceConnected(services, guild.org_id, config);
  await assertBrowserOptimizedReady(services, guild.org_id, config);
  await assertMediaModelsConnected(services, guild.org_id, config);
  await assertRepositoriesUsable(db, { id: null, guild_id: guild.id, org_id: guild.org_id }, config);
  await assertCanCreateAgent(policy, db, guild.org_id, config);
  const needs = agentNeedsOf(config);
  await assertGuildAgentRoom(db, guild.id, 1);
  const { machine, maxAgentsPerMachine, executionTarget } = await placeAgent(
    services,
    guild.org_id,
    operator.actorId,
    {
      guildId: guild.id,
      requested: request.machineId,
      needs,
    },
  );
  const agentId = newId("a");
  const draft: AgentDraft = {
    agent: { agentId, guildId: guild.id, name, config, focus, wakeTriggers, avatarShape, avatarColor },
    task: focus,
    placement: { machineId: machine.id, maxAgentsPerMachine, executionTarget },
  };
  try {
    return await addAgent(services, draft, { ...operator, guildId: guild.id, agentId }, new Date());
  } catch (error) {
    throw isNameConflict(error) ? nameConflictError(error) : error;
  }
}

/** The profile fields a settings patch changes, each validated; an absent one is null. */
function validateAgentProfile(patch: AgentSettingsPatch): AgentConfigPatch {
  const optional = <T>(value: string | undefined, validate: (raw: string) => T): T | null =>
    value === undefined ? null : validate(value);
  return {
    name: optional(patch.name, validateAgentName),
    avatarShape: optional(patch.avatarShape, validateAvatarShape),
    avatarColor: optional(patch.avatarColor, validateAvatarColor),
    focus: optional(patch.focus, validateFocus),
    wakeTriggers: optional(patch.wakeTriggers, validateWakeTriggers),
  };
}

/**
 * Refuses switching on a browser the agent did not have, or moving it onto a subscription, when
 * the policy's caps do not hold every instance of the agent.
 */
async function assertCanEnable(
  services: AgentServices,
  agent: AgentRow,
  config: AgentConfig,
  previous: AgentConfig,
): Promise<void> {
  const enablesBrowser = config.browser && !previous.browser;
  const movesToSubscription = countsAsSubscriptionAgent(config) && !countsAsSubscriptionAgent(previous);
  if (!enablesBrowser && !movesToSubscription) {
    return;
  }
  const instances = (await listInstances(services.db, agent.id)).length;
  if (enablesBrowser) {
    await assertCanEnableBrowser(services.policy, services.db, agent.org_id, instances);
  }
  if (movesToSubscription) {
    await assertCanAddSubscriptionAgent(services.policy, services.db, agent.org_id, instances);
  }
}

/** Refuses a rename while the agent's guild is being deleted or the agent is generating. */
function assertRenameable(services: AgentServices, agent: AgentRow): void {
  if (services.generation?.isDeletingGuild(agent.guild_id)) {
    throw new AgentError(409, "guild is being deleted");
  }
  if (isBusy(services, agent.id)) {
    throw new AgentError(409, "agent is already generating");
  }
}

/**
 * Writes the agent's new config and profile, on the machine `placement` chose: the agent moves
 * first, and moves back when the write fails.
 */
async function writeAgentSettings(
  services: AgentServices,
  agent: AgentRow,
  placement: Placement,
  change: AgentSettings,
): Promise<void> {
  const { machine, maxAgentsPerMachine, moves, executionTarget } = placement;
  const needs = agentNeedsOf(change.config);
  if (moves) {
    await generationOf(services).machines.moveAgent(agent.id, machine.id, {
      maxAgentsPerMachine, needs, executionTarget, targets: services.policy.targets,
    });
  }
  let row;
  try {
    row = await withTransaction(services.db, async (client) => {
      const current = await lockAgentPlacement(client, agent.id);
      if (!current) return null;
      if (current.machine_id !== machine.id) throw new AgentError(409, "agent placement changed");
      await resolveTarget(client, services.policy.targets, {
        orgId: current.org_id, guildId: current.guild_id, machineId: current.machine_id, requested: executionTarget,
      }, "write");
      return updateAgentConfig(client, agent.id, { config: change.config, ...change.profile }, new Date());
    });
  } catch (error) {
    if (moves) {
      await generationOf(services).machines.moveAgent(agent.id, agent.machine_id, {
        targets: services.policy.targets,
        executionTarget,
        needs: agentNeedsOf(agent.config),
      });
    }
    throw isNameConflict(error) ? nameConflictError(error) : error;
  }
  if (row === null) {
    throw new AgentError(404, "agent not found");
  }
}

/** The name, focus, and Task a change sets on an agent; a field left out keeps its value. */
export type AgentProfileChange = { name?: string; focus?: string; task?: string };

/** The change-log entry for an agent's name and focus going to `change`; null when neither changes. */
function agentProfileLog(agent: AgentRow, change: AgentProfileChange): ConfigChange | null {
  const renamed = change.name !== undefined && change.name !== agent.name;
  const refocused = change.focus !== undefined && change.focus !== agent.focus;
  if (!renamed && !refocused) {
    return null;
  }
  const parts = [...(renamed ? [`name to ${change.name}`] : []), ...(refocused ? ["focus"] : [])];
  return {
    agentId: agent.id,
    targetKind: "guild_text",
    targetId: agent.id,
    operation: "update",
    summary: `Changed agent ${agent.name}'s ${parts.join(" and ")}`,
  };
}

/**
 * Writes an agent's validated name, focus, and Task in the transaction `client` runs, each logged
 * against `actor`. The caller holds the agent's row lock, and moves a renamed agent's notes folder.
 */
export async function changeAgentProfile(
  client: Queryable,
  actor: ArtifactActor,
  agent: AgentRow,
  change: AgentProfileChange,
): Promise<void> {
  const { task, ...profile } = change;
  const log = agentProfileLog(agent, change);
  if (log) {
    try {
      await updateAgentConfig(client, agent.id, { config: agent.config, ...profile }, new Date());
    } catch (error) {
      throw isNameConflict(error) ? nameConflictError(error) : error;
    }
    await recordConfigChange(client, actor, log);
  }
  if (task !== undefined) {
    await writeAgentTask(client, actor, agent.id, { content: task, expectedVersion: agent.task_version });
  }
}

/** Moves a renamed agent's notes folder, putting its old name back when the folder cannot move. */
async function moveAgentNotes(
  services: AgentServices,
  agent: AgentRow,
  config: AgentConfig,
  name: string,
): Promise<void> {
  try {
    await services.notes.renameAgent(agent.org_slug, agent.guild_name, agent.name, name);
  } catch (error) {
    await updateAgentConfig(services.db, agent.id, { config, name: agent.name }, new Date());
    throw error;
  }
}

/**
 * Changes an agent's config and profile. A new config is validated and its model connected, or its
 * subscription's harness one the box does not turn off unless the agent is already on it; the
 * agent-optimized browser turned on, or given another browser model, must be ready, while an edit
 * that leaves both alone saves without the check; a repository newly picked is one the agent can
 * use; a browser switched on, or a move onto a subscription, is within the policy's caps; a rename waits while the agent generates and moves its notes folder; a
 * machine the config needs or the patch names moves the agent there. A browser switched off, or on
 * a new language, restarts; switching the agent-optimized browser does not. Only a guild admin
 * changes its tool-result turns.
 */
export async function reconfigureAgent(
  services: AgentServices,
  agent: AgentRow,
  userId: string,
  patch: AgentSettingsPatch,
): Promise<AgentRow> {
  const config = validateAgentConfig(patch.config);
  const previous = agent.config;
  assertSubscriptionAgent(config, previous);
  if (config.keep_tool_result_generations !== previous.keep_tool_result_generations) {
    await requireAdministeredGuild(services.db, agent.guild_id, userId);
  }
  await assertModelSourceConnected(services, agent.org_id, config);
  await assertBrowserOptimizedChangeReady(services, agent.org_id, config, previous);
  await assertMediaModelsConnected(services, agent.org_id, config, previous);
  await assertRepositoriesUsable(services.db, agent, config, previous);
  const needs = agentNeedsOf(config);
  const placement = await placeAgent(services, agent.org_id, userId, {
    requested: patch.machineId,
    needs,
    guildId: agent.guild_id,
    machineId: agent.machine_id,
    instances: (await listInstances(services.db, agent.id)).length,
  });
  await assertCanEnable(services, agent, config, previous);
  const profile = validateAgentProfile(patch);
  const name = profile.name ?? agent.name;
  const renamed = name !== agent.name ? name : null;
  if (renamed !== null) {
    assertRenameable(services, agent);
  }
  await writeAgentSettings(services, agent, placement, { config, profile });
  if (renamed !== null) {
    await moveAgentNotes(services, agent, config, renamed);
  }
  const browserOff = Boolean(previous.browser) && !config.browser;
  const newLanguage = config.browser && previous.browser_language !== config.browser_language;
  if ((browserOff || newLanguage) && services.generation) {
    await services.generation.machines.agentBrowserChanged(agent.id);
  }
  return reloadAgent(services.db, agent.id);
}

async function reloadAgent(db: Queryable, agentId: string): Promise<AgentRow> {
  const row = await getAgent(db, agentId);
  if (row === null) {
    throw new AgentError(404, "agent not found");
  }
  return row;
}

/** Moves the agent to the machine `machineId` names, within the policy's cap there. */
export async function moveAgentToMachine(
  services: AgentServices,
  agent: AgentRow,
  userId: string,
  machineId: string | null | undefined,
): Promise<AgentRow> {
  if (machineId === undefined || machineId === null) {
    throw new AgentError(422, "machine_id is required");
  }
  const { machine, maxAgentsPerMachine, moves, executionTarget } = await placeAgent(services, agent.org_id, userId, {
    requested: machineId,
    needs: agentNeedsOf(agent.config),
    guildId: agent.guild_id,
    machineId: agent.machine_id,
    instances: (await listInstances(services.db, agent.id)).length,
  });
  if (moves) {
    await generationOf(services).machines.moveAgent(agent.id, machine.id, {
      maxAgentsPerMachine, executionTarget, targets: services.policy.targets,
    });
  }
  return reloadAgent(services.db, agent.id);
}

/** The generation loop's instance lifecycle; refused on a box that cannot add or remove one. */
function instancesOf(services: AgentServices): Pick<InstanceLifecycle, "add" | "remove" | "copyLogins"> {
  const instances = generationOf(services).instances;
  if (!instances) {
    throw new AgentError(409, "this box cannot add or remove instances");
  }
  return instances;
}

/** One instance of an agent as its page lists it: its seat, state, logins, disk, and whether it generates. */
export type AgentInstanceView = {
  id: string;
  ordinal: number;
  state: InstanceRow["state"];
  generating: boolean;
  logins: InstanceRow["harness_logins"];
  workspace_mib: number | null;
};

/** The agent's instances, lowest ordinal first, and how many the policy lets it have. */
export async function listAgentInstances(
  services: AgentServices,
  agent: AgentRow,
): Promise<{ instances: AgentInstanceView[]; max_instances: number }> {
  const limits = await executionLimits(services.policy, agent.org_id);
  const generations = services.generation?.generations ?? null;
  const rows = await listInstances(services.db, agent.id);
  const instances = rows.map((row) => ({
    id: row.id,
    ordinal: row.ordinal,
    state: row.state,
    generating: generations?.isInstanceBusy({ agentId: agent.id, instanceId: row.id }) ?? false,
    logins: row.harness_logins,
    workspace_mib: row.workspace_mib,
  }));
  return { instances, max_instances: instancesPerAgent(limits) };
}

/**
 * Adds an instance of the agent at `ordinal`, within the policy's caps: the organisation's agents,
 * which count instances, the instances of one agent, and the instances on its machine.
 */
export async function addAgentInstance(
  services: AgentServices,
  agent: AgentRow,
  ordinal: number,
  copyLogins = false,
): Promise<AddedInstance> {
  const limits = await executionLimits(services.policy, agent.org_id);
  await assertCanCreateAgent(services.policy, services.db, agent.org_id, agent.config);
  const caps = {
    maxInstancesPerAgent: instancesPerAgent(limits),
    maxPerMachine: limits.maxAgentsPerMachine ?? undefined,
  };
  return instancesOf(services).add(agent.id, ordinal, caps, copyLogins);
}

/** Replaces one instance's browser profile with another instance's; harness logins are refused. */
export async function copyAgentLogins(services: AgentServices, agent: AgentRow, copy: LoginCopy): Promise<void> {
  await instancesOf(services).copyLogins(agent.id, copy);
}

/** Removes one instance of the agent, by id; never the primary. */
export async function removeAgentInstance(services: AgentServices, agent: AgentRow, instanceId: string): Promise<void> {
  await instancesOf(services).remove(agent.id, instanceId);
}

/** Deletes an agent with its runs and notes through the generation loop that runs it. */
export async function deleteAgent(services: AgentServices, agent: AgentRow): Promise<void> {
  await generationOf(services).deleteAgent(agent.id);
}
