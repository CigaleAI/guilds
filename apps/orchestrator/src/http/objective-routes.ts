import { Type } from "typebox";
import { requireVisibleRun } from "../agents/access.js";
import { requireVisibleGuild } from "../guilds/access.js";
import type { Notifications } from "../notifications/index.js";
import {
  addBriefEntry,
  addObjectiveNote,
  BriefEntrySchema,
  BriefTextSchema,
  changeObjective,
  listGuildObjectives,
  listObjectiveRunViews,
  listRunObjectiveViews,
  NewObjectiveSchema,
  NoteSchema,
  ObjectiveChangeSchema,
  ObjectiveListQuery,
  openObjective,
  readObjective,
  readTimeline,
  replaceObjectiveSpec,
  SpecSchema,
  TimelineQuery,
  writeBriefEntry,
  type ObjectiveOperatorServices,
} from "../objectives/operator.js";
import type { AppDeps, RouteApp } from "./deps.js";
import { currentUser } from "./identity.js";
import { GuildParams } from "./params.js";

/** The path of one objective of a guild. */
const ObjectiveParams = Type.Object({ guild_id: Type.String(), objective_id: Type.String() });

/** The path of one brief entry of an objective. */
const BriefEntryParams = Type.Object({
  guild_id: Type.String(),
  objective_id: Type.String(),
  entry_id: Type.String(),
});

/** The path of one run. */
const RunParams = Type.Object({ run_id: Type.String() });

/**
 * A guild's objectives, read and written by anyone who sees the guild: the same people who post to
 * its chat. Each route checks who the caller is in the guild now; a guild they do not see is a 404,
 * and so is an objective of another guild.
 */
export async function registerObjectiveRoutes(
  app: RouteApp,
  deps: AppDeps,
  notifications: Notifications,
): Promise<void> {
  const { db } = deps;
  const services: ObjectiveOperatorServices = {
    db,
    objectives: deps.generation?.objectives ?? null,
    chat: deps.generation?.groupChat ?? null,
    inbox: notifications,
  };

  app.get(
    "/api/guilds/:guild_id/objectives",
    { schema: { params: GuildParams, querystring: ObjectiveListQuery } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      return listGuildObjectives(services, guild.id, request.query);
    },
  );

  app.post(
    "/api/guilds/:guild_id/objectives",
    { schema: { params: GuildParams, body: NewObjectiveSchema } },
    async (request, reply) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      const opened = await openObjective(services, guild, { id: user.id, name: user.name }, request.body);
      return reply.code(201).send(opened);
    },
  );

  app.get(
    "/api/guilds/:guild_id/objectives/:objective_id",
    { schema: { params: ObjectiveParams } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      return readObjective(services, { guild_id: guild.id, id: request.params.objective_id });
    },
  );

  app.patch(
    "/api/guilds/:guild_id/objectives/:objective_id",
    { schema: { params: ObjectiveParams, body: ObjectiveChangeSchema } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      const edit = { guild, user: { id: user.id, name: user.name }, objectiveId: request.params.objective_id };
      return changeObjective(services, edit, request.body);
    },
  );

  app.put(
    "/api/guilds/:guild_id/objectives/:objective_id/spec",
    { schema: { params: ObjectiveParams, body: SpecSchema } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      const edit = { guild, user: { id: user.id, name: user.name }, objectiveId: request.params.objective_id };
      return replaceObjectiveSpec(services, edit, request.body);
    },
  );

  app.post(
    "/api/guilds/:guild_id/objectives/:objective_id/brief",
    { schema: { params: ObjectiveParams, body: BriefEntrySchema } },
    async (request, reply) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      const edit = { guild, user: { id: user.id, name: user.name }, objectiveId: request.params.objective_id };
      return reply.code(201).send(await addBriefEntry(services, edit, request.body));
    },
  );

  app.patch(
    "/api/guilds/:guild_id/objectives/:objective_id/brief/:entry_id",
    { schema: { params: BriefEntryParams, body: BriefTextSchema } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      const { objective_id: objectiveId, entry_id: entryId } = request.params;
      const edit = { guild, user: { id: user.id, name: user.name }, objectiveId, entryId };
      return writeBriefEntry(services, edit, request.body.text);
    },
  );

  app.delete(
    "/api/guilds/:guild_id/objectives/:objective_id/brief/:entry_id",
    { schema: { params: BriefEntryParams } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      const { objective_id: objectiveId, entry_id: entryId } = request.params;
      const edit = { guild, user: { id: user.id, name: user.name }, objectiveId, entryId };
      return writeBriefEntry(services, edit, null);
    },
  );

  app.post(
    "/api/guilds/:guild_id/objectives/:objective_id/notes",
    { schema: { params: ObjectiveParams, body: NoteSchema } },
    async (request, reply) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      const edit = { guild, user: { id: user.id, name: user.name }, objectiveId: request.params.objective_id };
      return reply.code(201).send(await addObjectiveNote(services, edit, request.body.reason));
    },
  );

  app.get(
    "/api/guilds/:guild_id/objectives/:objective_id/timeline",
    { schema: { params: ObjectiveParams, querystring: TimelineQuery } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      return readTimeline(services, { guild_id: guild.id, id: request.params.objective_id }, request.query);
    },
  );

  app.get(
    "/api/guilds/:guild_id/objectives/:objective_id/runs",
    { schema: { params: ObjectiveParams } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      return listObjectiveRunViews(services, { guild_id: guild.id, id: request.params.objective_id });
    },
  );

  app.get("/api/runs/:run_id/objectives", { schema: { params: RunParams } }, async (request) => {
    const user = await currentUser(db, request, deps);
    const run = await requireVisibleRun(db, request.params.run_id, user.id);
    return listRunObjectiveViews(services, run.id);
  });
}
