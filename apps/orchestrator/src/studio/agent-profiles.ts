// The name, focus, and Task of an agent outside the source guild, as the coach reads them and
// proposes to change them: the review of a request against the live agent, and the write once the
// operator applies it.

import { changeAgentProfile, type AgentProfileChange } from "../agents/service.js";
import { AgentError } from "../agents/errors.js";
import { AgentValidationError, validateAgentName, validateFocus } from "../agents/validation.js";
import { getAgent, guildHasOperatorNamed, listAgents, lockAgentTask, type AgentRow } from "../db/agents.js";
import { lockGuildAuthority } from "../db/guilds.js";
import type { Queryable } from "../db/pg.js";
import { studioActor } from "./actor.js";
import type { EditAgentProfileArguments } from "./edit-arguments.js";
import {
  assertBound,
  assertContent,
  awaitOperator,
  jsonHash,
  lineDelta,
  requireReason,
  type AgentProfileEdit,
  type AgentProfileField,
  type AgentProfileTarget,
  type StudioEditWidget,
} from "./edit-request.js";
import type { AgentRename, AppliedEdit, EditDeps, EditScope } from "./edits.js";
import { StudioConflictError, StudioUnprocessableError, artifactRefusal } from "./errors.js";
import { requireOperatorAdministers, requireStandingFocus } from "./guild-focus.js";
import { requireGuildAgent } from "./source-guild.js";

export const STUDIO_AGENT_PROFILE_TOOL = "studio_edit_agent_profile";

type AgentProfile = Pick<AgentRow, "name" | "focus" | "task">;

const PROFILE_FIELDS: readonly AgentProfileField[] = ["name", "focus", "task"];

/** The hash that binds a request to an agent's name, focus, and Task version. */
export function agentProfileRevision(agent: AgentRow): string {
  return jsonHash(["agent_profile", agent.guild_id, agent.id, agent.name, agent.focus, agent.task_version, agent.task_hash]);
}

/** Refuses a Task that is blank or too long. */
function assertTask(task: string): void {
  assertContent(task);
  if (!task.trim()) {
    throw new StudioUnprocessableError("task must not be empty");
  }
}

/** The fields a request sets, each checked as the agent's page checks it. */
function requestedProfile(args: EditAgentProfileArguments): AgentProfileChange {
  if (args.task !== undefined) {
    assertTask(args.task);
  }
  try {
    return {
      ...(args.name === undefined ? {} : { name: validateAgentName(args.name) }),
      ...(args.focus === undefined ? {} : { focus: validateFocus(args.focus) }),
      ...(args.task === undefined ? {} : { task: args.task }),
    };
  } catch (error) {
    if (error instanceof AgentValidationError) throw new StudioUnprocessableError(error.message);
    throw error;
  }
}

/** Refuses a name another agent of the guild or one of its operators goes by. */
async function assertNameFree(db: Queryable, agent: AgentRow, name: string): Promise<void> {
  const taken = (await listAgents(db, agent.guild_id)).some((other) => other.id !== agent.id && other.name === name);
  if (taken || (await guildHasOperatorNamed(db, agent.guild_id, name))) {
    throw new StudioConflictError(`the name ${name} is taken in this guild`);
  }
}

function renderProfile({ name, focus, task }: AgentProfile): string {
  return [`name: ${name}`, `focus: ${focus || "(empty)"}`, "", "Task", "", task].join("\n");
}

function profileEffects(agent: AgentRow, fields: AgentProfileField[], proposed: AgentProfile): string[] {
  const effects = [`Changes ${agent.name} (${agent.id}) of ${agent.guild_name} (${agent.guild_id}) and no other agent.`];
  if (fields.includes("name")) {
    effects.push(`Renames ${agent.name} to ${proposed.name}; Tasks, notes, and routines that name ${agent.name} are not rewritten.`);
  }
  effects.push("Takes effect from the agent's next run; a run already going keeps what it started with.");
  return effects;
}

/** A profile request checked against the live agent: the profile before and after, and the fields it writes. */
type AgentProfileReview = {
  title: string;
  target: AgentProfileTarget;
  fields: AgentProfileField[];
  baseHash: string;
  proposedHash: string;
  live: string;
  proposed: string;
  effects: string[];
  agent: AgentRow;
  change: AgentProfileChange;
};

/** Reviews a profile request against the live agent, under the operator's rights now. */
export async function reviewAgentProfile(
  deps: EditDeps,
  scope: EditScope,
  args: EditAgentProfileArguments,
): Promise<AgentProfileReview> {
  const guild = await requireOperatorAdministers(deps.db, scope, args.guild_id);
  const agent = await requireGuildAgent(deps.db, guild.id, scope.orgId, args.agent_id);
  const change = requestedProfile(args);
  const after: AgentProfile = { name: agent.name, focus: agent.focus, task: agent.task, ...change };
  const fields = PROFILE_FIELDS.filter((field) => after[field] !== agent[field]);
  if (!fields.length) {
    throw new StudioUnprocessableError("the proposal changes neither the agent's name, focus, nor Task");
  }
  if (fields.includes("name")) {
    await assertNameFree(deps.db, agent, after.name);
  }
  return {
    title: `Edit ${agent.name} of ${guild.name}`,
    target: { guild_id: guild.id, guild_name: guild.name, agent_id: agent.id, agent_name: agent.name },
    fields,
    baseHash: agentProfileRevision(agent),
    proposedHash: jsonHash(["agent_profile", agent.id, after.name, after.focus, after.task]),
    live: renderProfile(agent),
    proposed: renderProfile(after),
    effects: profileEffects(agent, fields, after),
    agent,
    change,
  };
}

/** The card a profile request pauses the turn on, bound to the focus it is made under, which must be on the agent's guild. */
export async function agentProfileEditRequest(
  deps: EditDeps,
  scope: EditScope,
  args: EditAgentProfileArguments,
): Promise<StudioEditWidget> {
  const reason = requireReason(args.reason);
  const review = await reviewAgentProfile(deps, scope, args);
  const focus = await requireStandingFocus(deps.db, scope, scope.sessionId);
  if (focus.state === "none" || focus.guild.id !== review.target.guild_id) {
    throw new StudioUnprocessableError("the agent's guild is not focused; call studio_focus_guild first");
  }
  if (args.base_revision !== review.baseHash) {
    throw new StudioConflictError("base_revision is stale; read the agent again with studio_get_focused_agent and rebuild the edit");
  }
  return awaitOperator(review.title, reason, {
    kind: "agent_profile",
    target: review.target,
    fields: review.fields,
    focus_seq: focus.seq,
    base_hash: review.baseHash,
    proposed_hash: review.proposedHash,
    lines: lineDelta(review.live, review.proposed),
    effects: review.effects,
  });
}

/** Refuses a rename while the agent generates or its guild is being deleted. */
function assertRenameable(deps: EditDeps, agent: AgentRow): void {
  if (deps.isDeletingGuild?.(agent.guild_id)) {
    throw new StudioConflictError("guild is being deleted");
  }
  if (deps.isAgentBusy?.(agent.id)) {
    throw new StudioConflictError("the agent is generating; rename it once its run ends");
  }
}

/**
 * Writes a profile request in the transaction `deps` runs on: the guild, the operator's role on it,
 * and the agent are locked before the request is reviewed again.
 */
export async function applyAgentProfile(
  deps: EditDeps,
  scope: EditScope,
  edit: AgentProfileEdit,
  args: EditAgentProfileArguments,
): Promise<AppliedEdit> {
  await lockGuildAuthority(deps.db, scope.user.id, [edit.target.guild_id]);
  await lockAgentTask(deps.db, scope.orgId, edit.target.agent_id);
  const review = await reviewAgentProfile(deps, scope, args);
  assertBound(review, edit, "agent");
  const { agent, change } = review;
  const renames = review.fields.includes("name");
  if (renames) {
    assertRenameable(deps, agent);
  }
  try {
    await changeAgentProfile(deps.db, studioActor(scope, { guildId: agent.guild_id, agentId: agent.id }), agent, change);
  } catch (error) {
    if (error instanceof AgentError) throw new StudioConflictError(error.message);
    throw artifactRefusal(error);
  }
  const renamedAgent = renames && change.name !== undefined ? { agent, change: { ...change, name: change.name } } : null;
  return { version: null, agentGuildId: agent.guild_id, ...(renamedAgent ? { renamedAgent } : {}) };
}

/**
 * Puts back, in the transaction `db` runs, the name, focus, and Task an applied request changed on an
 * agent. A field changed again since keeps its newer value. A Task put back is a new version, so
 * the request no longer matches the agent it was made on.
 */
export async function undoAgentProfile(db: Queryable, scope: EditScope, { agent, change }: AgentRename): Promise<void> {
  await lockAgentTask(db, scope.orgId, agent.id);
  const live = await getAgent(db, agent.id);
  if (!live) {
    return;
  }
  await changeAgentProfile(db, studioActor(scope, { guildId: agent.guild_id, agentId: agent.id }), live, {
    ...(live.name === change.name ? { name: agent.name } : {}),
    ...(live.focus === change.focus ? { focus: agent.focus } : {}),
    ...(live.task === change.task ? { task: agent.task } : {}),
  });
}
