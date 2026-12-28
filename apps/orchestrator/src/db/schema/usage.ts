/** Usage counters, each organisation's monthly usage, and each guild's daily usage. */
import {
  bigint,
  check,
  date,
  foreignKey,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { timestamptz } from "./columns.js";
import { guilds, orgs } from "./organisations.js";

export const usageCounters = pgTable(
  "usage_counters",
  {
    scope: text("scope", { enum: ["global", "org", "guild", "agent"] }).notNull(),
    scope_id: text("scope_id").notNull(),
    input_tokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    output_tokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    cache_read_tokens: bigint("cache_read_tokens", { mode: "number" }).notNull().default(0),
    cost_usd: numeric("cost_usd").notNull().default("0"),
    calls: bigint("calls", { mode: "number" }).notNull().default(0),
    browser_input_tokens: bigint("browser_input_tokens", { mode: "number" }).notNull().default(0),
    browser_output_tokens: bigint("browser_output_tokens", { mode: "number" }).notNull().default(0),
    browser_cost_usd: numeric("browser_cost_usd").notNull().default("0"),
    browser_calls: bigint("browser_calls", { mode: "number" }).notNull().default(0),
    updated_at: timestamptz("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.scope_id] }),
    check("usage_counters_scope_check", sql`${table.scope} IN ('global', 'org', 'guild', 'agent')`),
  ],
);

export const orgMonthlyUsage = pgTable(
  "org_monthly_usage",
  {
    org_id: text("org_id").notNull(),
    month: text("month").notNull(),
    input_tokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    output_tokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    cache_read_tokens: bigint("cache_read_tokens", { mode: "number" }).notNull().default(0),
    cost_usd: numeric("cost_usd").notNull().default("0"),
    calls: bigint("calls", { mode: "number" }).notNull().default(0),
    browser_input_tokens: bigint("browser_input_tokens", { mode: "number" }).notNull().default(0),
    browser_output_tokens: bigint("browser_output_tokens", { mode: "number" }).notNull().default(0),
    browser_cost_usd: numeric("browser_cost_usd").notNull().default("0"),
    browser_calls: bigint("browser_calls", { mode: "number" }).notNull().default(0),
    studio_builder_runs: bigint("studio_builder_runs", { mode: "number" }).notNull().default(0),
    updated_at: timestamptz("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.org_id, table.month] }),
    foreignKey({
      columns: [table.org_id],
      foreignColumns: [orgs.id],
      name: "org_monthly_usage_org_id_fkey",
    }).onDelete("cascade"),
  ],
);

/** What a guild's agents used on a UTC date, and how many of their runs failed. */
export const guildDailyUsage = pgTable(
  "guild_daily_usage",
  {
    guild_id: text("guild_id").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    input_tokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    output_tokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    cost_usd: numeric("cost_usd").notNull().default("0"),
    failed_runs: bigint("failed_runs", { mode: "number" }).notNull().default(0),
    subscription_reports: bigint("subscription_reports", { mode: "number" }).notNull().default(0),
    unpriced_reports: bigint("unpriced_reports", { mode: "number" }).notNull().default(0),
    partial_reports: bigint("partial_reports", { mode: "number" }).notNull().default(0),
    missing_token_reports: bigint("missing_token_reports", { mode: "number" }).notNull().default(0),
    updated_at: timestamptz("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.guild_id, table.day] }),
    foreignKey({
      columns: [table.guild_id],
      foreignColumns: [guilds.id],
      name: "guild_daily_usage_guild_id_fkey",
    }).onDelete("cascade"),
  ],
);

/** When the box began to count daily usage; one row. */
export const dailyUsageCollection = pgTable(
  "daily_usage_collection",
  {
    id: smallint("id").primaryKey().default(1),
    started_at: timestamptz("started_at").notNull(),
  },
  (table) => [check("daily_usage_collection_one_row", sql`${table.id} = 1`)],
);
