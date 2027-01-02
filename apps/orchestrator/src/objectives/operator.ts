// A guild's objectives as the people who see the guild read and write them on its pages.
import { Type, type Static } from "typebox";
import { listAgents } from "../db/agents.js";
import { markGroupChatSeen } from "../db/group-chat.js";
import type { GuildRow } from "../db/guilds.js";
import type { ObjectiveKey, ObjectiveRow } from "../db/objectives.js";
import type { Queryable } from "../db/pg.js";
import { groupMessageItem, type GroupMessageView } from "../db/views.js";
import type { GroupChat, MessageAuthor } from "../groupchat/index.js";
import type { ObjectiveUpdate, WaitingOn } from "./changes.js";
import { ObjectiveError } from "./errors.js";
import type { ObjectiveOrigin, Objectives } from "./index.js";
import { agentWithId, operatorWithId, type GuildPeople } from "./people.js";
import { mergeTimeline, type TimelineFilter } from "./timeline.js";
import { filterStates, validateReason, validateState } from "./validation.js";
import {
  objectiveDetail,
  objectiveItem,
  objectiveRunItem,
  type ObjectiveDetailView,
  type ObjectiveRunView,
  type ObjectiveView,
  type RunObjectiveView,
  type TimelineView,
} from "./views.js";

/** How many objectives a page of a guild's list holds. */
export const OBJECTIVE_PAGE = 200;

/** How many rows a page of an objective's timeline holds. */
export const TIMELINE_PAGE = 50;

/** What a guild's objectives are read and written with on its pages, built once from the app's services. */
export type ObjectiveOperatorServices = {
  db: Queryable;
  /** The guilds' objectives; absent on a box without a generation loop. */
  objectives: Objectives | null;
  /** The guilds' group chat, which a new objective's brief is posted to. */
  chat: GroupChat | null;
  /** Tells a user's open inboxes that their unread counts changed. */
  inbox: { ping(userIds: string[]): Promise<void> };
};

const LinkSchema = Type.Object({ label: Type.String(), url: Type.String() });

/** A new objective: its title, its summary, its brief, the agent in charge, and the operator the work is for. */
export const NewObjectiveSchema = Type.Object({
  title: Type.String(),
  summary: Type.String(),
  brief: Type.String(),
  agent_id: Type.String(),
  operator_user_id: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

export type NewObjective = Static<typeof NewObjectiveSchema>;

/** What a blocked objective waits on, as a page names it: exactly one of a request, an agent, and a line of text. */
const WaitingOnSchema = Type.Object({
  request_id: Type.Optional(Type.String()),
  agent_id: Type.Optional(Type.String()),
  text: Type.Optional(Type.String()),
});

/** A change to an objective's title, summary, state, people, or links; what is left out stays, and a null operator clears them. */
export const ObjectiveChangeSchema = Type.Object({
  title: Type.Optional(Type.String()),
  summary: Type.Optional(Type.String()),
  state: Type.Optional(Type.String()),
  waiting_on: Type.Optional(WaitingOnSchema),
  agent_id: Type.Optional(Type.String()),
  operator_user_id: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  add_links: Type.Optional(Type.Array(LinkSchema)),
  remove_links: Type.Optional(Type.Array(Type.String())),
  reason: Type.Optional(Type.String()),
});

export type ObjectiveChange = Static<typeof ObjectiveChangeSchema>;

/** The whole spec, and the version it was made from. */
export const SpecSchema = Type.Object({ content: Type.String(), expected_version: Type.Integer() });

/** A new brief entry, and the message of the guild's chat it cites. */
export const BriefEntrySchema = Type.Object({
  text: Type.String(),
  source_guild_seq: Type.Optional(Type.Integer({ minimum: 1 })),
});

/** The new text of a brief entry. */
export const BriefTextSchema = Type.Object({ text: Type.String() });

/** A note: a line added to the activity. */
export const NoteSchema = Type.Object({ reason: Type.String() });

/** How a guild's objectives are listed: the states kept, and the cursor of the page before. */
export const ObjectiveListQuery = Type.Object({
  state: Type.Optional(Type.String()),
  before: Type.Optional(Type.String()),
});

/** How an objective's timeline is read: the cursor of the page before, and the rows shown. */
export const TimelineQuery = Type.Object({
  before: Type.Optional(Type.String()),
  show: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("changes"), Type.Literal("messages")])),
});

/** A page of a guild's objectives, the cursor of the page after it, and how many of the guild's objectives are active. */
export type ObjectiveListView = { objectives: ObjectiveView[]; next_before: string | null; active_count: number };

/** A new objective with the message that posted its brief to the guild's chat. */
export type OpenedObjectiveView = { objective: ObjectiveDetailView; message: GroupMessageView };

/** The guilds' objectives; a box without a generation loop has none (503). */
export function objectivesOf(services: ObjectiveOperatorServices): Objectives {
  if (services.objectives === null) {
    throw new ObjectiveError(503, "generation is unavailable");
  }
  return services.objectives;
}

/** Where a write made on a page comes from: the user, with the reason and the source they give. */
function origin(user: MessageAuthor, reason = "", source: number | null = null): ObjectiveOrigin {
  return { writer: { type: "user", id: user.id, name: user.name }, runId: null, toolCallId: null, reason, source };
}

/** The agents and the operators of the guild, as an objective names its people from them. */
async function peopleOf(db: Queryable, guild: GuildRow): Promise<GuildPeople> {
  const agents = await listAgents(db, guild.id);
  return { operators: guild.operators, agents: agents.map(({ id, name }) => ({ id, name })) };
}

/** The objective whole, as its page shows it. */
async function detail(objectives: Objectives, objective: ObjectiveRow): Promise<ObjectiveDetailView> {
  const [brief, revisions] = await Promise.all([
    objectives.db.listBriefEntries(objective.id),
    objectives.db.listSpecRevisions(objective.id),
  ]);
  return objectiveDetail({ objective, brief, revisions });
}

/** A page of the guild's objectives that `state` keeps, the most recently changed first. */
export async function listGuildObjectives(
  services: ObjectiveOperatorServices,
  guildId: string,
  query: Static<typeof ObjectiveListQuery>,
): Promise<ObjectiveListView> {
  const objectives = objectivesOf(services);
  const states = filterStates(query.state);
  const page = await objectives.page(
    guildId,
    { ...(states ? { states } : {}), ...(query.before === undefined ? {} : { before: query.before }) },
    OBJECTIVE_PAGE,
  );
  return {
    objectives: page.objectives.map(objectiveItem),
    next_before: page.next,
    active_count: await objectives.db.countActiveObjectives(guildId),
  };
}

/** The guild's objective, whole. */
export async function readObjective(services: ObjectiveOperatorServices, key: ObjectiveKey): Promise<ObjectiveDetailView> {
  const objectives = objectivesOf(services);
  return detail(objectives, await objectives.get(key));
}

/**
 * Opens an objective as `user` and posts its brief to the guild's chat as their message, tagged to
 * the agent in charge alone and linked to the objective. The message counts as read by its author.
 */
export async function openObjective(
  services: ObjectiveOperatorServices,
  guild: GuildRow,
  user: MessageAuthor,
  body: NewObjective,
): Promise<OpenedObjectiveView> {
  const objectives = objectivesOf(services);
  const { chat } = services;
  if (chat === null) {
    throw new ObjectiveError(503, "generation is unavailable");
  }
  if (chat._is_deleting(guild.id)) {
    throw new ObjectiveError(409, "guild is being deleted");
  }
  if (!body.brief.trim()) {
    throw new ObjectiveError(422, "brief is required: what is asked for");
  }
  const people = await peopleOf(services.db, guild);
  const agent = agentWithId(people, "agent_id", body.agent_id);
  const operatorId = body.operator_user_id ?? null;
  const opened = await objectives.openWithMessage(
    {
      orgId: guild.org_id,
      guildId: guild.id,
      title: body.title,
      summary: body.summary,
      brief: body.brief,
      spec: "",
      agent,
      operator: operatorId === null ? null : operatorWithId(people, "operator_user_id", operatorId),
    },
    origin(user),
    {
      content: body.brief,
      taggedNames: [agent.name],
      taggedAgentIds: [agent.id],
      taggedUserIds: [],
      authorName: user.name,
      authorUserId: user.id,
    },
  );
  const message = groupMessageItem(opened.message);
  await markGroupChatSeen(services.db, { guild_id: guild.id, user_id: user.id, seen_through_seq: message.seq }, new Date());
  await chat.committed(guild.id, message);
  await services.inbox.ping([user.id]);
  return { objective: await detail(objectives, opened.objective), message };
}

/** What `waiting_on` names, with its agent found among the guild's. */
function waitingOn(argument: Static<typeof WaitingOnSchema>, people: GuildPeople): WaitingOn {
  const { request_id: requestId, agent_id: agentId, text } = argument;
  if ([requestId, agentId, text].filter((part) => part !== undefined).length !== 1) {
    throw new ObjectiveError(422, "waiting_on names exactly one of request_id, agent_id, and text");
  }
  if (requestId !== undefined) {
    return { kind: "request", requestId };
  }
  if (agentId !== undefined) {
    const agent = agentWithId(people, "waiting_on.agent_id", agentId);
    return { kind: "agent", agentId: agent.id, agentName: agent.name };
  }
  return { kind: "other", text: text ?? "" };
}

/** The operator a change names: the guild's operator with that user, or nobody for null. */
function operatorOf(people: GuildPeople, userId: string | null): NonNullable<ObjectiveUpdate["operator"]> | null {
  return userId === null ? null : operatorWithId(people, "operator_user_id", userId);
}

/** The update a change asks for, with its people found among the guild's. */
function updateOf(body: ObjectiveChange, people: GuildPeople): ObjectiveUpdate {
  return {
    ...(body.title === undefined ? {} : { title: body.title }),
    ...(body.summary === undefined ? {} : { summary: body.summary }),
    ...(body.state === undefined ? {} : { state: validateState(body.state) }),
    ...(body.waiting_on === undefined ? {} : { waitingOn: waitingOn(body.waiting_on, people) }),
    ...(body.agent_id === undefined ? {} : { agent: agentWithId(people, "agent_id", body.agent_id) }),
    ...(body.operator_user_id === undefined ? {} : { operator: operatorOf(people, body.operator_user_id) }),
    ...(body.add_links === undefined ? {} : { addLinks: body.add_links }),
    ...(body.remove_links === undefined ? {} : { removeLinks: body.remove_links }),
  };
}

/** One write a user makes to an objective on its page: who writes, and which objective. */
export type ObjectiveEdit = { guild: GuildRow; user: MessageAuthor; objectiveId: string };

/** A write a user makes to one brief entry of an objective. */
export type BriefEntryEdit = ObjectiveEdit & { entryId: string };

/** The page of a timeline a reader asks for: the cursor of the page before, and the rows shown. */
export type TimelineRead = { before?: string | undefined; show?: TimelineFilter | undefined };

function keyOf(edit: ObjectiveEdit): ObjectiveKey {
  return { guild_id: edit.guild.id, id: edit.objectiveId };
}

/** Changes the objective's title, summary, state, people, or links, and returns it whole. */
export async function changeObjective(
  services: ObjectiveOperatorServices,
  edit: ObjectiveEdit,
  body: ObjectiveChange,
): Promise<ObjectiveDetailView> {
  const objectives = objectivesOf(services);
  const reason = validateReason(body.reason, false);
  const update = updateOf(body, await peopleOf(services.db, edit.guild));
  const outcome = await objectives.update(keyOf(edit), update, origin(edit.user, reason));
  return detail(objectives, outcome.objective);
}

/** Replaces the whole spec with `content`, made from `expected_version`, and returns the objective whole. */
export async function replaceObjectiveSpec(
  services: ObjectiveOperatorServices,
  edit: ObjectiveEdit,
  body: Static<typeof SpecSchema>,
): Promise<ObjectiveDetailView> {
  const objectives = objectivesOf(services);
  const outcome = await objectives.replaceSpec(keyOf(edit), body.content, body.expected_version, origin(edit.user));
  return detail(objectives, outcome.objective);
}

/** Adds a brief entry, and returns the objective whole. */
export async function addBriefEntry(
  services: ObjectiveOperatorServices,
  edit: ObjectiveEdit,
  body: Static<typeof BriefEntrySchema>,
): Promise<ObjectiveDetailView> {
  const objectives = objectivesOf(services);
  const from = origin(edit.user, "", body.source_guild_seq ?? null);
  const outcome = await objectives.writeBrief(keyOf(edit), { action: "add", text: body.text }, from);
  return detail(objectives, outcome.objective);
}

/** Replaces the text of the brief entry `entryId`, or removes it when `text` is null, and returns the objective whole. */
export async function writeBriefEntry(
  services: ObjectiveOperatorServices,
  edit: BriefEntryEdit,
  text: string | null,
): Promise<ObjectiveDetailView> {
  const objectives = objectivesOf(services);
  const { entryId } = edit;
  const change = text === null ? ({ action: "remove", entryId } as const) : ({ action: "edit", entryId, text } as const);
  const outcome = await objectives.writeBrief(keyOf(edit), change, origin(edit.user));
  return detail(objectives, outcome.objective);
}

/** Adds a note to the objective's activity, and returns the objective whole. */
export async function addObjectiveNote(
  services: ObjectiveOperatorServices,
  edit: ObjectiveEdit,
  reason: string,
): Promise<ObjectiveDetailView> {
  const objectives = objectivesOf(services);
  const outcome = await objectives.addNote(keyOf(edit), origin(edit.user, validateReason(reason, true)));
  return detail(objectives, outcome.objective);
}

/** A page of the objective's timeline, newest first: its activity entries and the chat messages linked to it. */
export async function readTimeline(
  services: ObjectiveOperatorServices,
  key: ObjectiveKey,
  query: TimelineRead,
): Promise<TimelineView> {
  const objectives = objectivesOf(services);
  const objective = await objectives.get(key);
  return mergeTimeline(objectives.db, objective, { before: query.before, show: query.show ?? "all", limit: TIMELINE_PAGE });
}

/** The runs linked to the objective, the most recently linked first. */
export async function listObjectiveRunViews(services: ObjectiveOperatorServices, key: ObjectiveKey): Promise<ObjectiveRunView[]> {
  const objectives = objectivesOf(services);
  const objective = await objectives.get(key);
  return (await objectives.db.listObjectiveRuns(objective.id)).map(objectiveRunItem);
}

/** The objectives the run is linked to, in the order it was linked to them. */
export async function listRunObjectiveViews(services: ObjectiveOperatorServices, runId: string): Promise<RunObjectiveView[]> {
  return objectivesOf(services).db.listRunObjectives(runId);
}
