import { Type } from "typebox";
import { requireVisibleAgent } from "../agents/access.js";
import { userActor } from "../lib/change-actor.js";
import { generationLoopOf } from "../generation/operator.js";
import { requireVisibleGuild } from "../guilds/access.js";
import { scheduleItem } from "../schedules/item.js";
import { createRoutine, deleteRoutine, updateRoutine } from "../schedules/operator.js";
import { RoutineChangeInput, RoutineTimingInput } from "../schedules/input.js";
import { scheduleChanges } from "../schedules/service.js";
import type { AppDeps, RouteApp } from "./deps.js";
import { currentUser } from "./identity.js";
import { AgentParams, GuildParams } from "./params.js";

/** A new routine: what it is for, what the agent is told, when it runs, and the instance it is pinned to. */
const RoutineDraftSchema = Type.Object({
  description: Type.String(),
  instruction: Type.String(),
  ...RoutineTimingInput.properties,
  instance_id: RoutineChangeInput.properties.instance_id,
});

/** The path of one routine of an agent. */
const RoutineParams = Type.Object({ agent_id: Type.String(), schedule_id: Type.String() });

/** An agent's routines, and a guild's across its agents. */
export async function registerScheduleRoutes(app: RouteApp, deps: AppDeps): Promise<void> {
  const { db, schedules } = deps;

  app.get(
    "/api/guilds/:guild_id/schedules",
    { schema: { params: GuildParams } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      return schedules.listForGuild(guild.id);
    },
  );

  app.get(
    "/api/agents/:agent_id/schedules",
    { schema: { params: AgentParams } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const agent = await requireVisibleAgent(db, request.params.agent_id, user.id);
      return schedules.viewsForAgent(agent.id);
    },
  );

  app.post(
    "/api/agents/:agent_id/schedules",
    { schema: { params: AgentParams, body: RoutineDraftSchema } },
    async (request, reply) => {
      const user = await currentUser(db, request, deps);
      const agent = await requireVisibleAgent(db, request.params.agent_id, user.id);
      const body = request.body;
      const row = await createRoutine(deps, userActor(user), agent, {
        when: { cron: body.cron ?? null, window: body.window ?? null },
        description: body.description,
        instruction: body.instruction,
        instanceId: body.instance_id ?? null,
      });
      return reply.code(201).send(scheduleItem(row));
    },
  );

  app.patch(
    "/api/agents/:agent_id/schedules/:schedule_id",
    { schema: { params: RoutineParams, body: RoutineChangeInput } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const agent = await requireVisibleAgent(db, request.params.agent_id, user.id);
      const routine = { agent, scheduleId: request.params.schedule_id };
      const row = await updateRoutine(deps, userActor(user), routine, scheduleChanges(request.body));
      return scheduleItem(row);
    },
  );

  app.delete(
    "/api/agents/:agent_id/schedules/:schedule_id",
    { schema: { params: RoutineParams } },
    async (request, reply) => {
      const user = await currentUser(db, request, deps);
      const agent = await requireVisibleAgent(db, request.params.agent_id, user.id);
      await deleteRoutine(deps, userActor(user), { agent, scheduleId: request.params.schedule_id });
      return reply.code(204).send();
    },
  );

  app.post(
    "/api/agents/:agent_id/schedules/:schedule_id/trigger",
    { schema: { params: RoutineParams } },
    async (request, reply) => {
      const user = await currentUser(db, request, deps);
      const agent = await requireVisibleAgent(db, request.params.agent_id, user.id);
      const loop = generationLoopOf({ loop: deps.generation ?? null });
      const runId = await loop.runs.triggerScheduleRun(agent.id, request.params.schedule_id);
      return reply.code(201).send({ run_id: runId });
    },
  );
}
