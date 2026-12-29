import type { AgentRow } from "../db/agents.js";
import { listAgents, listAllAgents } from "../db/agents.js";
import { listGuilds, type GuildRow } from "../db/guilds.js";
import type { Queryable } from "../db/pg.js";
import { listOrgs, type OrgRow } from "../db/orgs.js";
import { formatColumnTimestamp } from "../db/codecs.js";
import { getDailyUsageStart, getUsage, listUsageCounters, sumDailyUsage, utcDay } from "../db/usage.js";
import { canSeeGuild } from "../guilds/operators.js";
import { studioUsageByOrg } from "../studio/session.js";
import { dailySeries, TREND_DAYS, utcDayBefore, type UsageTrend } from "./daily.js";
import {
  orgUsage,
  usageCounterKey,
  usageFields,
  usageTree,
  type AgentUsage,
  type GuildUsage,
  type OrgUsage,
  type PlatformUsage,
  type RecordedUsage,
  type UsageRows,
  type UsageSource,
} from "./index.js";

/** A coach whose conversations spend tokens, by organisation. */
type CoachUsage = { usageByOrg(): Promise<UsageRows> };

/** What usage is read through: the database, and the Builder coach a box runs. */
export type UsageServices = {
  db: Queryable;
  builder?: CoachUsage | undefined;
};

/** The usage the box has recorded: its counters, and what Studio sessions and the Builder coach spent per organisation. */
async function recordedUsage(services: UsageServices): Promise<RecordedUsage> {
  const counters = new Map<string, UsageSource>();
  for (const row of await listUsageCounters(services.db)) {
    counters.set(usageCounterKey(row.scope, row.scope_id), row);
  }
  return {
    counters,
    studioByOrg: await studioUsageByOrg(services.db),
    builderByOrg: services.builder ? await services.builder.usageByOrg() : new Map(),
  };
}

/** The organisation's guilds `userId` may see; every one when null. */
async function visibleOrgGuilds(db: Queryable, orgId: string, userId: string | null): Promise<GuildRow[]> {
  return (await listGuilds(db)).filter(
    (guild) => guild.org_id === orgId && (userId === null || canSeeGuild(guild, userId)),
  );
}

/** One organisation's usage by guild and agent, limited to the guilds `userId` may see; every guild when null. */
export async function usageForOrg(
  services: UsageServices,
  org: Pick<OrgRow, "id" | "name" | "slug">,
  userId: string | null,
): Promise<OrgUsage> {
  const guilds = await visibleOrgGuilds(services.db, org.id, userId);
  const guildIds = new Set(guilds.map((guild) => guild.id));
  const agents = (await listAllAgents(services.db)).filter((agent) => guildIds.has(agent.guild_id));
  return orgUsage(org, guilds, agents, await recordedUsage(services));
}

/** The last `TREND_DAYS` UTC dates' usage of the organisation's guilds `userId` may see, summed over those guilds alone. */
export async function usageTrendForOrg(
  services: Pick<UsageServices, "db">,
  org: Pick<OrgRow, "id">,
  userId: string,
  now: Date,
): Promise<UsageTrend> {
  const { db } = services;
  const today = utcDay(now);
  const guildIds = (await visibleOrgGuilds(db, org.id, userId)).map((guild) => guild.id);
  const startedAt = await getDailyUsageStart(db);
  const rows = await sumDailyUsage(db, guildIds, utcDayBefore(today, TREND_DAYS - 1), today);
  return {
    collection_started_at: formatColumnTimestamp(startedAt),
    days: dailySeries(rows, startedAt, today),
  };
}

/** Every organisation's usage plus the server total, for the instance admin. */
export async function usageForPlatform(services: UsageServices): Promise<PlatformUsage> {
  const { db } = services;
  const [orgs, guilds, agents] = await Promise.all([
    listOrgs(db),
    listGuilds(db),
    listAllAgents(db),
  ]);
  return usageTree({ orgs, guilds, agents, ...(await recordedUsage(services)) });
}

/** A guild's usage, and each of its agents'. */
export async function usageForGuild(db: Queryable, guild: GuildRow): Promise<GuildUsage> {
  const agents = await listAgents(db, guild.id);
  return {
    id: guild.id,
    name: guild.name,
    ...usageFields(await getUsage(db, "guild", guild.id)),
    agents: await Promise.all(
      agents.map(async (agent) => ({
        id: agent.id,
        name: agent.name,
        avatar_shape: agent.avatar_shape || "teardrop",
        avatar_color: agent.avatar_color || "#7c5cff",
        ...usageFields(await getUsage(db, "agent", agent.id)),
      })),
    ),
  };
}

/** An agent's usage, with its homes' size and the disk of the machine that stores them. */
export async function usageForAgent(db: Queryable, agent: AgentRow): Promise<AgentUsage> {
  return {
    id: agent.id,
    name: agent.name,
    guild_id: agent.guild_id,
    guild_name: agent.guild_name,
    workspace_mib: agent.workspace_mib,
    max_workspace_mib: agent.config.max_workspace_mib,
    machine: {
      id: agent.home_machine_id,
      name: agent.home_machine_name,
      workspace_mib: agent.home_machine_workspace_mib,
      max_workspace_mib: agent.home_machine_max_workspace_mib,
    },
    ...usageFields(await getUsage(db, "agent", agent.id)),
  };
}
