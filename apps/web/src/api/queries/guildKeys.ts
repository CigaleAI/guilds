/** Query keys of guilds. Identity is fixed for the page's life, so keys carry no user or org. */
export const guildKeys = {
  guilds: ["guilds"] as const,
  guild: (guildId: string) => ["guild", guildId] as const,
  guildSchedules: (guildId: string) => ["guild", guildId, "schedules"] as const,
  guildUsage: (guildId: string) => ["guild", guildId, "usage"] as const,
  guildRepositories: (guildId: string) => ["guild", guildId, "repositories"] as const,
};
