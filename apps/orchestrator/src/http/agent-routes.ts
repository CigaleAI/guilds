import { Type } from "typebox";
import { requireVisibleAgent } from "../agents/access.js";
import {
  addAgentInstance,
  listAgentInstances,
  copyAgentLogins,
  deleteAgent,
  removeAgentInstance,
  stopAgentInstance,
  listBrokenPromptEmbeds,
  listGuildAgents,
  type AgentRequest,
  type AgentSettingsPatch,
} from "../agents/service.js";
import {
  createAgentFromPage,
  loadAgentPage,
  moveAgentToMachineFromPage,
  reconfigureAgentFromPage,
  type AgentPageServices,
} from "../access/agent-page.js";
import { requireVisibleGuild } from "../guilds/access.js";
import { OPEN_POLICY } from "../policy/index.js";
import type { RouteApp, RouteDeps } from "./deps.js";
import { currentUser } from "./identity.js";
import { AgentParams, GuildParams } from "./params.js";
import { instanceChangeLimit } from "./rate-limit.js";

/** An instance to add: the ordinal it takes; a taken ordinal is 409, so a retry adds one. */
const InstanceAddSchema = Type.Object({
  ordinal: Type.Integer({ minimum: 2, maximum: 8 }),
  copy_logins: Type.Optional(Type.Boolean()),
});

/**
 * What to copy into an instance from another of the agent's: its browser profile, which replaces
 * the destination's. Harness logins are named so a client can ask; each is refused until its copy
 * is verified against its provider.
 */
const LoginCopySchema = Type.Object({
  source_instance_id: Type.String(),
  browser: Type.Boolean(),
  harnesses: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
});

/** One instance of an agent, by its id. */
const InstanceParams = Type.Object({ agent_id: Type.String(), instance_id: Type.String() });

/** The machine an agent goes on, by id; null or left out lets the organisation's placement choose. */
const MachineIdField = Type.Optional(Type.Union([Type.String(), Type.Null()]));

/** An agent's profile fields as a request sends them. */
const AgentProfileFields = {
  focus: Type.Optional(Type.String()),
  wake_triggers: Type.Optional(Type.String()),
  avatar_shape: Type.Optional(Type.String()),
  avatar_color: Type.Optional(Type.String()),
  machine_id: MachineIdField,
};

/** A new agent: its name, its config document (checked by the agent's own validation), and its profile. */
const AgentDraftSchema = Type.Object({
  name: Type.String(),
  config: Type.Unknown(),
  ...AgentProfileFields,
});

/** A change to an agent's config and profile; a profile field left out keeps its value. */
const AgentSettingsSchema = Type.Object({
  name: Type.Optional(Type.String()),
  config: Type.Optional(Type.Unknown()),
  ...AgentProfileFields,
});

/** The machine an agent moves to. */
const AgentMachineSchema = Type.Object({ machine_id: MachineIdField });

/** A guild's agents: listed, created, configured, moved between machines, and deleted. */
export async function registerAgentRoutes(app: RouteApp, deps: RouteDeps): Promise<void> {
  const { db } = deps;
  const services: AgentPageServices = {
    db,
    notes: deps.notes,
    artifacts: deps.artifacts,
    policy: deps.policy ?? OPEN_POLICY,
    modelCredentials: deps.modelCredentials,
    generation: deps.generation ?? null,
    mcp: deps.mcp ?? null,
  };
  const limited = await instanceChangeLimit(app, deps);

  app.get("/api/guilds/:guild_id/agents", { schema: { params: GuildParams } }, async (request) => {
    const user = await currentUser(db, request, deps);
    const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
    return listGuildAgents(services, guild.id);
  });

  app.get(
    "/api/guilds/:guild_id/embed-status",
    { schema: { params: GuildParams } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const guild = await requireVisibleGuild(db, request.params.guild_id, user.id);
      return { agents: await listBrokenPromptEmbeds(services, guild) };
    },
  );

  app.post(
    "/api/guilds/:guild_id/agents",
    { schema: { params: GuildParams, body: AgentDraftSchema } },
    async (request, reply) => {
      const user = await currentUser(db, request, deps);
      const body = request.body;
      const draft: AgentRequest = {
        name: body.name,
        focus: body.focus ?? "",
        wakeTriggers: body.wake_triggers ?? "",
        avatarShape: body.avatar_shape,
        avatarColor: body.avatar_color,
        config: body.config,
        machineId: body.machine_id,
      };
      const page = await createAgentFromPage(services, request.params.guild_id, user, draft);
      return reply.code(201).send(page);
    },
  );

  app.get("/api/agents/:agent_id", { schema: { params: AgentParams } }, async (request) => {
    const user = await currentUser(db, request, deps);
    return loadAgentPage(services, request.params.agent_id, user.id);
  });

  app.delete(
    "/api/agents/:agent_id",
    { schema: { params: AgentParams } },
    async (request, reply) => {
      const user = await currentUser(db, request, deps);
      const agent = await requireVisibleAgent(db, request.params.agent_id, user.id);
      await deleteAgent(services, agent);
      return reply.code(204).send();
    },
  );

  app.put(
    "/api/agents/:agent_id/config",
    { schema: { params: AgentParams, body: AgentSettingsSchema } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const body = request.body;
      const patch: AgentSettingsPatch = {
        config: body.config,
        machineId: body.machine_id,
        name: body.name,
        focus: body.focus,
        wakeTriggers: body.wake_triggers,
        avatarShape: body.avatar_shape,
        avatarColor: body.avatar_color,
      };
      return reconfigureAgentFromPage(services, request.params.agent_id, user.id, patch);
    },
  );

  app.get("/api/agents/:agent_id/instances", { schema: { params: AgentParams } }, async (request) => {
    const user = await currentUser(db, request, deps);
    const agent = await requireVisibleAgent(db, request.params.agent_id, user.id);
    return listAgentInstances(services, agent);
  });

  app.post(
    "/api/agents/:agent_id/instances",
    { schema: { params: AgentParams, body: InstanceAddSchema }, ...limited },
    async (request, reply) => {
      const user = await currentUser(db, request, deps);
      const agent = await requireVisibleAgent(db, request.params.agent_id, user.id);
      const instance = await addAgentInstance(services, agent, request.body.ordinal, request.body.copy_logins === true);
      return reply
        .code(201)
        .send({ id: instance.id, ordinal: instance.ordinal, state: instance.state, logins: instance.logins });
    },
  );

  app.post(
    "/api/agents/:agent_id/instances/:instance_id/logins",
    { schema: { params: InstanceParams, body: LoginCopySchema }, ...limited },
    async (request, reply) => {
      const user = await currentUser(db, request, deps);
      const agent = await requireVisibleAgent(db, request.params.agent_id, user.id);
      await copyAgentLogins(services, agent, {
        source: request.body.source_instance_id,
        destination: request.params.instance_id,
        browser: request.body.browser,
        harnesses: request.body.harnesses ?? [],
      });
      return reply.code(204).send();
    },
  );

  app.post(
    "/api/agents/:agent_id/instances/:instance_id/stop",
    { schema: { params: InstanceParams }, ...limited },
    async (request, reply) => {
      const user = await currentUser(db, request, deps);
      const agent = await requireVisibleAgent(db, request.params.agent_id, user.id);
      await stopAgentInstance(services, agent, request.params.instance_id);
      return reply.code(204).send();
    },
  );

  app.delete(
    "/api/agents/:agent_id/instances/:instance_id",
    { schema: { params: InstanceParams }, ...limited },
    async (request, reply) => {
      const user = await currentUser(db, request, deps);
      const agent = await requireVisibleAgent(db, request.params.agent_id, user.id);
      await removeAgentInstance(services, agent, request.params.instance_id);
      return reply.code(204).send();
    },
  );

  app.put(
    "/api/agents/:agent_id/machine",
    { schema: { params: AgentParams, body: AgentMachineSchema } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const machineId = request.body.machine_id;
      return moveAgentToMachineFromPage(services, request.params.agent_id, user.id, machineId);
    },
  );
}
