import { listAgents } from "../db/agents.js";
import { getGuild } from "../db/guilds.js";
import { bindQuery, type Queryable } from "../db/pg.js";
import type { ObjectiveLink } from "../db/schema/index.js";
import type { ObjectiveUpdate, WaitingOn } from "./changes.js";
import { ObjectiveError } from "./errors.js";
import { formatCreated, formatObjective, formatObjectiveList, formatWrite } from "./format.js";
import type { ObjectiveOrigin, Objectives, ObjectiveWriteOutcome } from "./index.js";
import { agentNamed, operatorNamed, type GuildPeople } from "./people.js";
import { filterStates, validateReason, validateState } from "./validation.js";

/** How many objectives `objective_list` returns a page. */
export const OBJECTIVE_LIST_PAGE = 30;

/** How many activity entries `objective_get` returns a page. */
export const OBJECTIVE_ACTIVITY_PAGE = 10;

/** The db/ functions the objective tools read a guild's people through, on `db`. */
function runObjectivesDatabase(db: Queryable) {
  return { getGuild: bindQuery(db, getGuild), listAgents: bindQuery(db, listAgents) };
}

export type RunObjectivesDatabase = ReturnType<typeof runObjectivesDatabase>;

/** The tool call an objective tool serves: the run that makes it, its agent, and its guild, all from trusted context. */
export type ObjectiveCall = {
  runId: string;
  agentId: string;
  agentName: string;
  guildId: string;
  toolCallId: string;
};

/** What every write of an objective tool carries: the objective, the reason, and the message cited as the cause. */
type WriteArguments = { id: string; reason: string; source?: number };

export type ObjectiveCreateArguments = Omit<WriteArguments, "id"> & { title: string; summary: string; brief?: string; spec?: string };

export type ObjectiveListArguments = { state?: string; in_charge?: string; before?: string };

export type ObjectiveGetArguments = { id: string; activity_before?: string };

export type ObjectiveBriefArguments = WriteArguments & { action: "add" | "edit" | "remove"; text?: string; entry?: string };

export type ObjectiveSpecArguments = WriteArguments & {
  old_text?: string;
  new_text?: string;
  content?: string;
  expected_version?: number;
};

/** What a blocked objective waits on, as a tool call names it: exactly one of its parts. */
export type WaitingOnArgument = { request_id?: string; agent?: string; text?: string };

export type ObjectiveUpdateArguments = WriteArguments & {
  title?: string;
  summary?: string;
  state?: string;
  waiting_on?: WaitingOnArgument;
  agent?: string;
  operator?: string;
  add_links?: ObjectiveLink[];
  remove_links?: string[];
};

export type ObjectiveNoteArguments = WriteArguments;

/** What `waiting_on` names, with its agent found among the guild's. */
function waitingOn(argument: WaitingOnArgument, people: GuildPeople): WaitingOn {
  const { request_id: requestId, agent, text } = argument;
  if ([requestId, agent, text].filter((part) => part !== undefined).length !== 1) {
    throw new ObjectiveError(422, "waiting_on names exactly one of request_id, agent, and text");
  }
  if (requestId !== undefined) {
    return { kind: "request", requestId };
  }
  if (agent !== undefined) {
    const found = agentNamed(people, "waiting_on.agent", agent);
    return { kind: "agent", agentId: found.id, agentName: found.name };
  }
  return { kind: "other", text: text ?? "" };
}

/** The update a call of `objective_update` asks for, with its people found among the guild's. */
function updateOf(args: ObjectiveUpdateArguments, people: GuildPeople): ObjectiveUpdate {
  return {
    ...(args.title === undefined ? {} : { title: args.title }),
    ...(args.summary === undefined ? {} : { summary: args.summary }),
    ...(args.state === undefined ? {} : { state: validateState(args.state) }),
    ...(args.waiting_on === undefined ? {} : { waitingOn: waitingOn(args.waiting_on, people) }),
    ...(args.agent === undefined ? {} : { agent: agentNamed(people, "agent", args.agent) }),
    ...(args.operator === undefined ? {} : { operator: operatorNamed(people, "operator", args.operator) }),
    ...(args.add_links === undefined ? {} : { addLinks: args.add_links }),
    ...(args.remove_links === undefined ? {} : { removeLinks: args.remove_links }),
  };
}

/** The text a brief write of `action` needs, refused when the call leaves it out. */
function required<T>(value: T | undefined, parameter: string, action: string): T {
  if (value === undefined) {
    throw new ObjectiveError(422, `${parameter} is required to ${action}`);
  }
  return value;
}

/**
 * The objective tools of runs: each call reads or writes the objectives of the run's guild as the
 * run's agent, and answers with text. Trusted context names the guild, the agent, and the run.
 */
export class RunObjectives {
  constructor(
    private readonly objectives: Objectives,
    private readonly db: RunObjectivesDatabase,
  ) {}

  /** Where a write of `call` comes from: its agent, its run, and the reason and source it gives. */
  private origin(call: ObjectiveCall, args: Omit<WriteArguments, "id">): ObjectiveOrigin {
    return {
      writer: { type: "agent", id: call.agentId, name: call.agentName },
      runId: call.runId,
      toolCallId: call.toolCallId,
      reason: validateReason(args.reason, true),
      source: args.source ?? null,
    };
  }

  /** The agents and the operators of the run's guild, with its organisation. */
  private async people(guildId: string): Promise<GuildPeople & { orgId: string }> {
    const guild = await this.db.getGuild(guildId);
    if (guild === null) {
      throw new ObjectiveError(404, "guild is not available");
    }
    const agents = await this.db.listAgents(guildId);
    return { orgId: guild.org_id, operators: guild.operators, agents: agents.map(({ id, name }) => ({ id, name })) };
  }

  /** Opens an objective with the calling agent in charge. */
  async create(call: ObjectiveCall, args: ObjectiveCreateArguments): Promise<string> {
    const { orgId } = await this.people(call.guildId);
    const brief = args.brief ?? null;
    const objective = await this.objectives.open(
      {
        orgId,
        guildId: call.guildId,
        title: args.title,
        summary: args.summary,
        brief,
        spec: args.spec ?? "",
        agent: { id: call.agentId, name: call.agentName },
        operator: null,
      },
      this.origin(call, args),
    );
    return formatCreated(objective, brief);
  }

  /** Lists a page of the guild's objectives, the most recently changed first. */
  async list(call: ObjectiveCall, args: ObjectiveListArguments): Promise<string> {
    const states = filterStates(args.state);
    const agent = args.in_charge === undefined ? null : agentNamed(await this.people(call.guildId), "in_charge", args.in_charge);
    const page = await this.objectives.page(
      call.guildId,
      {
        ...(states ? { states } : {}),
        ...(agent ? { agentId: agent.id } : {}),
        ...(args.before === undefined ? {} : { before: args.before }),
      },
      OBJECTIVE_LIST_PAGE,
    );
    return formatObjectiveList(page.objectives, page.next);
  }

  /** Returns the objective whole, with a page of its activity. */
  async get(call: ObjectiveCall, args: ObjectiveGetArguments): Promise<string> {
    const objective = await this.objectives.get({ guild_id: call.guildId, id: args.id });
    const brief = await this.objectives.db.listBriefEntries(objective.id);
    const activity = await this.objectives.activityPage(objective.id, args.activity_before, OBJECTIVE_ACTIVITY_PAGE);
    return formatObjective({ objective, brief, activity: activity.entries, activityBefore: activity.next });
  }

  /** Adds a brief entry, replaces the text of one, or removes one. */
  async writeBrief(call: ObjectiveCall, args: ObjectiveBriefArguments): Promise<string> {
    const key = { guild_id: call.guildId, id: args.id };
    const origin = this.origin(call, args);
    if (args.action === "add") {
      return written(await this.objectives.writeBrief(key, { action: "add", text: required(args.text, "text", "add an entry") }, origin));
    }
    const entryId = required(args.entry, "entry", `${args.action} an entry`);
    if (args.action === "remove") {
      return written(await this.objectives.writeBrief(key, { action: "remove", entryId }, origin));
    }
    const text = required(args.text, "text", "edit an entry");
    return written(await this.objectives.writeBrief(key, { action: "edit", entryId, text }, origin));
  }

  /** Replaces one passage of the spec, or the whole spec made from the version the call names. */
  async writeSpec(call: ObjectiveCall, args: ObjectiveSpecArguments): Promise<string> {
    const key = { guild_id: call.guildId, id: args.id };
    const origin = this.origin(call, args);
    const { old_text: oldText, new_text: newText, content, expected_version: expectedVersion } = args;
    const passage = oldText !== undefined || newText !== undefined;
    const whole = content !== undefined || expectedVersion !== undefined;
    if (passage === whole) {
      throw new ObjectiveError(422, "give old_text with new_text to replace one passage, or content with expected_version to replace the whole spec");
    }
    if (passage) {
      const replaced = required(oldText, "old_text", "replace a passage");
      return written(await this.objectives.replaceSpecPassage(key, replaced, required(newText, "new_text", "replace a passage"), origin));
    }
    const text = required(content, "content", "replace the whole spec");
    const version = required(expectedVersion, "expected_version", "replace the whole spec");
    return written(await this.objectives.replaceSpec(key, text, version, origin));
  }

  /** Changes the title, the summary, the state, the people, or the links. */
  async update(call: ObjectiveCall, args: ObjectiveUpdateArguments): Promise<string> {
    const origin = this.origin(call, args);
    const update = updateOf(args, await this.people(call.guildId));
    return written(await this.objectives.update({ guild_id: call.guildId, id: args.id }, update, origin));
  }

  /** Adds a `note` entry: the reason is the note. */
  async note(call: ObjectiveCall, args: ObjectiveNoteArguments): Promise<string> {
    return written(await this.objectives.addNote({ guild_id: call.guildId, id: args.id }, this.origin(call, args)));
  }
}

function written(outcome: ObjectiveWriteOutcome): string {
  return formatWrite(outcome.objective, outcome.entry, outcome.sizes);
}

/** The objective tools of runs, writing through `objectives` and reading a guild's people on `db`. */
export function runObjectives(db: Queryable, objectives: Objectives): RunObjectives {
  return new RunObjectives(objectives, runObjectivesDatabase(db));
}
