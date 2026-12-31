import { Type } from "typebox";
import { requireAdministeredGuild, requireVisibleGuild } from "../guilds/access.js";
import { RequestError, type OperatorRequests } from "../requests/index.js";
import type { AppDeps, RouteApp } from "./deps.js";
import { currentUser } from "./identity.js";
import { GuildParams } from "./params.js";

/** The path of one operator request of a guild. */
const RequestParams = Type.Object({ guild_id: Type.String(), request_id: Type.String() });

/** An operator's answer to a request. */
const AnswerBody = Type.Object({ content: Type.String() });

/** The operator a request is moved to. */
const RecipientBody = Type.Object({ user_id: Type.String() });

/** The guilds' operator requests; a box without a generation loop has none (503). */
function requestsOf(deps: AppDeps): OperatorRequests {
  if (!deps.generation) {
    throw new RequestError(503, "generation is unavailable");
  }
  return deps.generation.requests;
}

/**
 * A guild's operator requests: listed for anyone who sees the guild, answered by the operator a
 * request waits on, and withdrawn or moved to another operator by a guild admin. Each write
 * checks who the caller is in the guild now.
 */
export async function registerRequestRoutes(app: RouteApp, deps: AppDeps): Promise<void> {
  const { db } = deps;

  app.get(
    "/api/guilds/:guild_id/requests",
    { schema: { params: GuildParams } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      return requestsOf(deps).list(guild.id);
    },
  );

  app.post(
    "/api/guilds/:guild_id/requests/:request_id/answer",
    { schema: { params: RequestParams, body: AnswerBody } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      const actor = { userId: user.id, userName: user.name };
      return requestsOf(deps).answer(guild, request.params.request_id, actor, request.body.content);
    },
  );

  app.post(
    "/api/guilds/:guild_id/requests/:request_id/withdraw",
    { schema: { params: RequestParams } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireAdministeredGuild(db, request.params.guild_id, user.id);
      const actor = { userId: user.id, userName: user.name };
      return requestsOf(deps).withdraw(guild, request.params.request_id, actor);
    },
  );

  app.put(
    "/api/guilds/:guild_id/requests/:request_id/recipient",
    { schema: { params: RequestParams, body: RecipientBody } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireAdministeredGuild(db, request.params.guild_id, user.id);
      return requestsOf(deps).reassign(guild, request.params.request_id, request.body.user_id);
    },
  );
}
