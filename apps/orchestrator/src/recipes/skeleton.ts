import { writeBinding } from "../access/bindings.js";
import { addAgent } from "../agents/service.js";
import { addInstance, setInstanceState } from "../db/instances.js";
import { writeAgentPrompt } from "../artifacts/prompt.js";
import { validateAgentConfig, validateAgentConfigToStore } from "../agents/validation.js";
import { operatorActor } from "../artifacts/actors.js";
import { createCollection } from "../artifacts/collections.js";
import { ArtifactError } from "../artifacts/errors.js";
import type { AccessGrant, ArtifactActor } from "../artifacts/types.js";
import type { CollectionView } from "../artifacts/store.js";
import { accessRaises, type AccessRaise } from "../artifacts/access.js";
import { raiseAccess } from "../artifacts/access-lists.js";
import { isNoteKeyTaken, writeNote } from "../artifacts/notes.js";
import type { OrgMembershipRow } from "../db/orgs.js";
import { insertRecipeApply, type RecipeApplyRow } from "../db/recipe-applies.js";
import type { RecipeRow } from "../db/recipes.js";
import type {
  ApplyCreated,
  ApplyPlan,
  PlannedCollection,
  PlannedConnection,
  ApplyPreview,
  CollectionPlan,
  RecipeDocument,
  RecipeNote,
  RecipeRole,
} from "../db/schema/index.js";
import type { UserRow } from "../db/users.js";
import { GuildAgentLimitError } from "../guilds/errors.js";
import { addGuild, assertGuildAgentRoom } from "../guilds/service.js";
import type { ChangeActor } from "../lib/change-actor.js";
import { newId } from "../lib/ids.js";
import { assertCanCreateAgents, assertCanCreateGuild, assertCanPlaceAgents, instancesPerAgent } from "../policy/index.js";
import { agentsOfRoles } from "./access.js";
import type { ApplyChoices, RecipeApply } from "./apply.js";
import { checklistFromPlan, grantReusedSecrets, writeOverlays } from "./checklist.js";
import { ApplyUndoError, RecipeConflictError, RecipeError } from "./errors.js";
import { plannedAgents, previewApply, roleHarnessMap, roleModelMap } from "./plan.js";
import { clippedInstruction, prepareRecipeForApply, roleBrowses, roleInstances, roleRunsOnSubscription, rolesInstances, rolePromptText, schedulesForRole, withTrailingNewline } from "./prepare.js";
import { recipeNotePath, rewriteRecipePathsToDisplayPaths, rewriteRolesToNames } from "./rewrite.js";
import { undoApply } from "./undo.js";

// The skeleton of an apply: the guild, its agents with their Prompts, scripts, paused routines and
// native tools, the recipe's notes and collections with their access, and the reused connections'
// overlays. A failure removes what the skeleton created so far.

/** What a skeleton is created from: the organisation, the operator who applies, and the recipe. */
export type SkeletonSource = { org: OrgMembershipRow; user: UserRow; recipeRow: RecipeRow };

/** The state of a skeleton while it is created: where it goes, who writes it, and what it made so far. */
type Skeleton = {
  apply: RecipeApply;
  source: SkeletonSource;
  orgId: string;
  guildId: string;
  guildName: string;
  executionTarget: string | undefined;
  machineId: string;
  maxAgentsPerMachine: number | null;
  now: Date;
  actor: ArtifactActor;
  names: Map<string, string>;
  roleToAgent: Map<string, string>;
  /** The display path each recipe note was written at, by every name the recipe links it with. */
  noteHref: Map<string, string>;
  created: ApplyCreated & { guild: boolean };
};

/** Refuses a preview the skeleton cannot be created from, naming what the operator still has to settle. */
function assertApplicable(preview: ApplyPreview, recipeRow: RecipeRow): string {
  if (recipeRow.status !== "ready") {
    throw new RecipeError("recipe is not approved");
  }
  if (preview.errors.length) {
    const messages = preview.errors.map((item) => item.message).filter(Boolean);
    throw new RecipeError(`recipe has blocking validation errors: ${messages.join("; ")}`);
  }
  if (preview.machine_id === null) {
    throw new RecipeError("choose the machine the agents go on");
  }
  if (preview.collisions.length) {
    throw new RecipeConflictError(`agent names already exist: ${preview.collisions.join(", ")}`);
  }
  const unchosen = preview.models.filter((item) => !item.model).map((item) => item.role);
  if (unchosen.length) {
    throw new RecipeError(`choose a model for ${unchosen.join(", ")}`);
  }
  const withoutHarness = preview.harnesses.filter((item) => !item.harness).map((item) => item.role);
  if (withoutHarness.length) {
    throw new RecipeError(`choose a harness for ${withoutHarness.join(", ")}`);
  }
  return preview.machine_id;
}

/** Refuses what the organisation's policy does not allow: the instances on the machine, a new guild, or the agents, counted by their instances. */
async function assertAllowed(
  apply: RecipeApply,
  target: { orgId: string; machineId: string; guildId: string | undefined },
  recipe: RecipeDocument,
): Promise<number | null> {
  const maxAgentsPerMachine = await assertCanPlaceAgents(apply.policy, apply.db, target.orgId, {
    machineId: target.machineId,
    agents: rolesInstances(recipe.roles),
  });
  if (!target.guildId) {
    await assertCanCreateGuild(apply.policy, apply.db, target.orgId);
  }
  await assertCanCreateAgents(apply.policy, apply.db, target.orgId, {
    agents: rolesInstances(recipe.roles),
    browserAgents: rolesInstances(recipe.roles.filter(roleBrowses)),
    subscriptionAgents: rolesInstances(recipe.roles.filter(roleRunsOnSubscription)),
  });
  try {
    await assertGuildAgentRoom(apply.db, target.guildId || null, recipe.roles.length);
  } catch (error) {
    if (error instanceof GuildAgentLimitError) {
      throw new RecipeConflictError(error.message);
    }
    throw error;
  }
  return maxAgentsPerMachine;
}

/** The operator writing as the agent `agentId` of the skeleton's guild. */
function agentOperator(skeleton: Skeleton, agentId: string): ArtifactActor {
  const { org, user } = skeleton.source;
  return operatorActor({ orgId: org.id, actorId: user.id, actorName: user.name, guildId: skeleton.guildId, agentId });
}

function rememberNoteHref(skeleton: Skeleton, note: RecipeNote, displayPath: string): void {
  skeleton.noteHref.set(note.id, displayPath);
  skeleton.noteHref.set(`recipe:${note.id}`, displayPath);
  skeleton.noteHref.set(recipeNotePath(note), displayPath);
}

/** The access list the recipe gives a note or a collection: the new guild at its `guild` mode, and its writers' agents at write. */
function appliedAccess(
  skeleton: Skeleton,
  item: Pick<RecipeNote, "guild" | "writers">,
): AccessRaise {
  return {
    guildId: skeleton.guildId,
    mode: item.guild ?? null,
    writerIds: agentsOfRoles(item.writers, skeleton.roleToAgent),
  };
}

/**
 * The rows a recipe note starts with: the organisation at its `org` mode, the new guild at its
 * `guild` mode, and its writers' agents at write, leaving out a row the others already give; a
 * note that states none of them is written by the new guild.
 */
function recipeNoteAccess(skeleton: Skeleton, note: RecipeNote): AccessGrant[] {
  const orgRows: AccessGrant[] = note.org ? [{ type: "org", id: skeleton.source.org.id, mode: note.org }] : [];
  const rows = [...orgRows, ...accessRaises(orgRows, appliedAccess(skeleton, note))];
  return rows.length ? rows : [{ type: "guild", id: skeleton.guildId, mode: "write" }];
}

/**
 * Creates one recipe note as the operator, with the access list the recipe gives it, remembering
 * where it went. A key the organisation already uses takes the new guild's name as a prefix.
 */
async function writeRecipeNote(skeleton: Skeleton, note: RecipeNote): Promise<void> {
  const taken = await isNoteKeyTaken(skeleton.apply.artifacts, skeleton.source.org.id, note.key);
  const written = await writeNote(skeleton.apply.artifacts, skeleton.actor, {
    key: taken ? `${skeleton.guildName}-${note.key}` : note.key,
    content: note.body,
    title: note.key,
    startingAccess: recipeNoteAccess(skeleton, note),
    // No live note has version 0, so a note of that key written meanwhile is a conflict, not overwritten.
    expectedVersion: 0,
  });
  skeleton.created.notes.push(written.row.id);
  rememberNoteHref(skeleton, note, written.href);
}

async function createGuild(skeleton: Skeleton, recipe: RecipeDocument): Promise<void> {
  const { org, user } = skeleton.source;
  const guild = {
    guildId: skeleton.guildId,
    name: skeleton.guildName,
    orgId: org.id,
    about: recipe.guild.about,
    description: recipe.guild.description,
    agentMessageLimit: recipe.guild.group_agent_message_limit,
    creatorUserId: user.id,
  };
  await addGuild(skeleton.apply, {
    guild, orgSlug: org.slug, executionTarget: skeleton.executionTarget, machineId: skeleton.machineId,
  }, skeleton.actor, skeleton.now);
  skeleton.created.guild = true;
}

async function createAgent(skeleton: Skeleton, role: RecipeRole, recipe: RecipeDocument): Promise<void> {
  const agentId = newId("a");
  const agent = {
    agentId,
    guildId: skeleton.guildId,
    name: skeleton.names.get(role.role) ?? role.name_suggestion,
    // The guild has none of the role's repositories yet: each reaches the agent when its checklist step passes.
    config: validateAgentConfigToStore({ ...role.config, repositories: [], read_only_repositories: [] }),
    focus: role.focus,
    wakeTriggers: role.wake_triggers,
    avatarShape: role.avatar_shape,
    avatarColor: role.avatar_color,
  };
  await addAgent(
    skeleton.apply,
    {
      agent,
      prompt: withTrailingNewline(rewriteRolesToNames(rolePromptText(role, recipe), skeleton.names)),
      placement: {
        placedBy: skeleton.source.user.id,
        machineId: skeleton.machineId,
        executionTarget: skeleton.executionTarget,
        maxAgentsPerMachine: skeleton.maxAgentsPerMachine,
      },
    },
    skeleton.actor,
    skeleton.now,
  );
  skeleton.created.agents.push(agentId);
  skeleton.roleToAgent.set(role.role, agentId);
  await addRoleInstances(skeleton, agentId, roleInstances(role));
}

/**
 * Gives a new agent the instances its role asks for beyond the first, each `ready` on
 * the agent's machine. A new agent has no runs: each home is made when its first run starts.
 * Undoing the apply deletes the agent, and its instances with it.
 */
async function addRoleInstances(skeleton: Skeleton, agentId: string, count: number): Promise<void> {
  if (count < 2) {
    return;
  }
  const { limits } = await skeleton.apply.policy.standing(skeleton.orgId);
  const caps = {
    maxInstancesPerAgent: instancesPerAgent(limits),
    maxPerMachine: skeleton.maxAgentsPerMachine,
  };
  for (let ordinal = 2; ordinal <= count; ordinal += 1) {
    const result = await addInstance(skeleton.apply.db, { agentId, ordinal, caps }, skeleton.now);
    if ("refused" in result) {
      throw new RecipeError(`instance #${ordinal} could not be added: ${result.refused.replace("_", " ")}`, 409);
    }
    await setInstanceState(skeleton.apply.db, result.instance.id, "ready");
  }
}

/** Writes the recipe's notes once its agents exist, each with its access list. */
async function writeNotes(skeleton: Skeleton, recipe: RecipeDocument): Promise<void> {
  for (const note of recipe.notes) {
    await writeRecipeNote(skeleton, note);
  }
}

/** `text` with the recipe's note links turned into the display paths the notes were written at. */
function linkedText(skeleton: Skeleton, text: string, what: string): string {
  const rewritten = rewriteRecipePathsToDisplayPaths(text, skeleton.noteHref);
  if (rewritten.unresolved.length) {
    throw new RecipeError(`${what} has unresolved file links: ${rewritten.unresolved.join(", ")}`);
  }
  return rewritten.text;
}

async function writeNativeAccess(skeleton: Skeleton, role: RecipeRole, agentId: string): Promise<void> {
  const actor: ChangeActor = skeleton.actor;
  for (const [tool, enabled] of Object.entries(role.native_tools)) {
    await writeBinding(
      skeleton.apply.db,
      {
        bindingId: newId("bind"),
        catalogKind: "native_tool",
        catalogId: tool,
        scope: "agent",
        scopeId: agentId,
        enabled,
        connectionId: null,
      },
      skeleton.now,
      actor,
    );
  }
}

async function createScripts(skeleton: Skeleton, role: RecipeRole, agentId: string): Promise<void> {
  const scriptLimit = validateAgentConfig(role.config).max_scripts;
  if (role.scripts.length > scriptLimit) {
    throw new RecipeError(`${role.role} has ${role.scripts.length} scripts; max_scripts is ${scriptLimit}`);
  }
  for (const script of role.scripts) {
    await skeleton.apply.scripts.create(
      agentOperator(skeleton, agentId),
      agentId,
      script.name,
      script.description,
      script.source,
      script.parameters,
      { maxScripts: scriptLimit },
    );
  }
}

async function createRoutines(skeleton: Skeleton, role: RecipeRole, recipe: RecipeDocument, agentId: string): Promise<void> {
  for (const schedule of schedulesForRole(role, recipe)) {
    const instruction = linkedText(
      skeleton,
      rewriteRolesToNames(schedule.instruction || rolePromptText(role, recipe), skeleton.names),
      `${role.role} schedule ${schedule.key}`,
    );
    await skeleton.apply.schedules.create(skeleton.actor, agentId, {
      when: { cron: schedule.cron ?? null, window: schedule.window ?? null },
      description: schedule.description,
      instruction: clippedInstruction(instruction),
      paused: true,
    });
  }
}

/** Gives each role's agent its Prompt with links resolved, its scripts, its paused routines and its native tools. */
async function fillAgent(skeleton: Skeleton, role: RecipeRole, recipe: RecipeDocument): Promise<void> {
  const agentId = skeleton.roleToAgent.get(role.role);
  if (!agentId) return;
  const named = withTrailingNewline(rewriteRolesToNames(rolePromptText(role, recipe), skeleton.names));
  const prompt = linkedText(skeleton, named, `${role.role} standing prompt`);
  if (prompt.trim()) {
    await writeAgentPrompt(skeleton.apply.db, agentOperator(skeleton, agentId), agentId, { content: prompt });
  }
  await createScripts(skeleton, role, agentId);
  await createRoutines(skeleton, role, recipe, agentId);
  await writeNativeAccess(skeleton, role, agentId);
}

/** Creates a collection the plan creates, with the access list the recipe gives it; returns its id. */
async function createPlannedCollection(skeleton: Skeleton, item: CollectionPlan): Promise<string> {
  let created: CollectionView;
  try {
    created = await createCollection(skeleton.apply.artifacts, skeleton.actor, {
      name: item.name,
      purpose: item.purpose,
      columns: item.columns,
      ...(item.scope === "guild" ? { guildId: skeleton.guildId } : {}),
      access: appliedAccess(skeleton, item),
    });
  } catch (error) {
    if (error instanceof ArtifactError && error.status === 409) {
      throw new RecipeConflictError(`collection ${item.name} was created in the organisation while applying; preview again`);
    }
    throw error;
  }
  skeleton.created.collections.push(created.id);
  return created.id;
}

/**
 * Creates each planned collection with its access list, or reuses it and raises its access list;
 * returns them as the plan keeps them.
 */
async function settleCollections(skeleton: Skeleton, planned: CollectionPlan[]): Promise<PlannedCollection[]> {
  const settled: PlannedCollection[] = [];
  for (const item of planned) {
    const collectionId = item.action === "create" ? await createPlannedCollection(skeleton, item) : item.collection_id;
    if (item.action !== "create" && collectionId) {
      await raiseAccess(
        skeleton.apply.artifacts,
        skeleton.actor,
        { kind: "collection", id: collectionId },
        appliedAccess(skeleton, item),
      );
    }
    settled.push({ name: item.name, action: item.action, collection_id: collectionId, guild: item.guild, writers: item.writers });
  }
  return settled;
}

/** Binds the recipe's overlays on each connection the plan reuses. */
async function bindReusedConnections(skeleton: Skeleton, planned: PlannedConnection[]): Promise<PlannedConnection[]> {
  const { org, recipeRow } = skeleton.source;
  const target = {
    recipe_id: recipeRow.id,
    org_id: org.id,
    guild_id: skeleton.guildId,
    names: plannedAgents(skeleton.names, skeleton.roleToAgent),
  };
  const bound: PlannedConnection[] = [];
  for (const connection of planned) {
    if (connection.action === "reuse" && connection.connection_id) {
      await writeOverlays(skeleton.apply, target, { server: connection.server, connectionId: connection.connection_id }, skeleton.actor);
      bound.push({ ...connection, bound: true });
    } else {
      bound.push({ ...connection });
    }
  }
  return bound;
}

/** Removes what the skeleton created so far, as an abort of the apply would; returns each deletion that failed. */
async function rollBack(skeleton: Skeleton): Promise<string[]> {
  const { guild, ...made } = skeleton.created;
  return undoApply(skeleton.apply, skeleton.actor, { ...made, guildId: guild ? skeleton.guildId : null });
}

/** Creates everything the skeleton holds and records the apply with its plan and checklist. */
async function build(skeleton: Skeleton, recipe: RecipeDocument, preview: ApplyPreview, choices: ApplyChoices): Promise<RecipeApplyRow> {
  const { org, user, recipeRow } = skeleton.source;
  if (preview.guild_id === null) {
    await createGuild(skeleton, recipe);
  }
  for (const role of recipe.roles) {
    await createAgent(skeleton, role, recipe);
  }
  await writeNotes(skeleton, recipe);
  for (const role of recipe.roles) {
    await fillAgent(skeleton, role, recipe);
  }
  const { guild: _guild, ...created } = skeleton.created;
  const plan: ApplyPlan = {
    created,
    names: plannedAgents(skeleton.names, skeleton.roleToAgent),
    collections: await settleCollections(skeleton, preview.collections),
    connections: await bindReusedConnections(skeleton, preview.connections),
    secrets: preview.secrets,
    activate_keys: choices.activate_keys ?? recipe.roles.flatMap((role) => schedulesForRole(role, recipe).map((item) => item.key)),
  };
  return insertRecipeApply(
    skeleton.apply.db,
    {
      applyId: newId("rpl"),
      orgId: org.id,
      recipeId: recipeRow.id,
      createdByUserId: user.id,
      guildId: skeleton.guildId,
      createdGuild: skeleton.created.guild,
      recipeBodyVersion: recipeRow.body_version,
      preview,
      plan,
      checklist: checklistFromPlan(recipe, plan),
      warnings: preview.findings,
    },
    skeleton.now,
  );
}

/**
 * Applies an approved recipe: creates its skeleton as previewed with `choices` and records the
 * apply with its open checklist. Reused secrets reach the new guild once the apply stands.
 */
export async function createSkeleton(
  apply: RecipeApply,
  source: SkeletonSource,
  choices: ApplyChoices = {},
): Promise<RecipeApplyRow> {
  const { org, user, recipeRow } = source;
  const preview = await previewApply(apply, source, choices);
  const machineId = assertApplicable(preview, recipeRow);
  const recipe = prepareRecipeForApply(recipeRow.body, {
    models: roleModelMap(preview.models),
    harnesses: roleHarnessMap(preview.harnesses),
  });
  const maxAgentsPerMachine = await assertAllowed(apply, { orgId: org.id, machineId, guildId: preview.guild_id ?? undefined }, recipe);
  const guildId = preview.guild_id ?? newId("guild");
  const skeleton: Skeleton = {
    apply,
    source,
    orgId: org.id,
    guildId,
    guildName: preview.guild_name,
    executionTarget: preview.execution_target,
    machineId,
    maxAgentsPerMachine,
    now: new Date(),
    actor: operatorActor({ orgId: org.id, actorId: user.id, actorName: user.name, guildId }),
    names: new Map(preview.names.map((item) => [item.role, item.name])),
    roleToAgent: new Map(),
    noteHref: new Map(),
    created: { guild: false, agents: [], collections: [], notes: [] },
  };
  let applied: RecipeApplyRow;
  try {
    applied = await build(skeleton, recipe, preview, choices);
  } catch (error) {
    // The failure is thrown as it is when the undo is whole, else as the cause of what the undo left.
    const left = await rollBack(skeleton);
    if (left.length) {
      throw new ApplyUndoError(left, error instanceof Error ? error : undefined);
    }
    throw error;
  }
  // Granted once the apply stands: a rolled-back guild would take a secret whose only grant it held.
  return grantReusedSecrets(apply, applied, user);
}
