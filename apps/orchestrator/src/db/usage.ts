import type { InferSelectModel } from "drizzle-orm";
import type pg from "pg";
import { RowMissing } from "./errors.js";
import { type Queryable, stamp } from "./pg.js";
import {
  dailyUsageCollection,
  guildDailyUsage,
  orgMonthlyUsage,
  usageCounters,
  type CompletionMetadata,
  type CostSource,
  type HarnessMessageMetadata,
  type ReportedToolMetadata,
  type RunError,
  type RunInputMetadata,
} from "./schema/index.js";

export const GLOBAL_SCOPE = "global";
export const GLOBAL_SCOPE_ID = "";

/**
 * What one message adds to the usage counters. A model call, an image's or a video's among
 * them, adds its tokens and one call; a `browse` call adds its tokens, cost and one browser call.
 * `cost_usd` is the total of both.
 */
export type UsageDelta = {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cost_usd: number;
  calls: number;
  browser_input_tokens: number;
  browser_output_tokens: number;
  browser_cost_usd: number;
  browser_calls: number;
};

/** The UTC month a usage row is counted under, as `YYYY-MM`. */
export function utcMonth(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** The UTC date a daily usage row is counted under, as `YYYY-MM-DD`. */
export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * The usage a message's metadata records: an assistant message's completion, how much of a
 * harness turn's tokens its reply holds, what an `image_generate` or a `browse` result spent, or
 * what the video a message delivers spent.
 */
export type UsageMetadata = Partial<Pick<CompletionMetadata, "usage" | "cost_usd" | "cost_source">> &
  Pick<Partial<HarnessMessageMetadata>, "usage_extent"> &
  Partial<Pick<ReportedToolMetadata, "browser_usage" | "image_usage">> &
  Partial<Pick<RunInputMetadata, "video_usage">>;

/** The tokens and cost a message's metadata records, or null when it records no usage. */
export function usageDelta(metadata: UsageMetadata): UsageDelta | null {
  if (metadata.usage !== undefined) {
    const { input_tokens, output_tokens, cache_read_tokens } = metadata.usage;
    return {
      input_tokens,
      output_tokens,
      cache_read_tokens,
      cost_usd: metadata.cost_usd ?? 0,
      calls: 1,
      browser_input_tokens: 0,
      browser_output_tokens: 0,
      browser_cost_usd: 0,
      browser_calls: 0,
    };
  }
  const media = metadata.image_usage ?? metadata.video_usage;
  if (media !== undefined) {
    return {
      input_tokens: media.input_tokens,
      output_tokens: media.output_tokens,
      cache_read_tokens: 0,
      cost_usd: media.cost_usd,
      calls: 1,
      browser_input_tokens: 0,
      browser_output_tokens: 0,
      browser_cost_usd: 0,
      browser_calls: 0,
    };
  }
  const browse = metadata.browser_usage;
  if (browse === undefined) {
    return null;
  }
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cost_usd: browse.cost_usd,
    calls: 0,
    browser_input_tokens: browse.jev_input_tokens + browse.llm_input_tokens,
    browser_output_tokens: browse.jev_output_tokens + browse.llm_output_tokens,
    browser_cost_usd: browse.cost_usd,
    browser_calls: 1,
  };
}

/** The cost a message's metadata records, the `cost_usd` column stored beside it. */
export function messageCostUsd(metadata: UsageMetadata): number | null {
  const delta = usageDelta(metadata);
  return delta === null ? null : delta.cost_usd;
}

export type GuildDailyUsageRow = InferSelectModel<typeof guildDailyUsage>;

export type DailyUsageCollectionRow = InferSelectModel<typeof dailyUsageCollection>;

/**
 * What a guild's daily row counts. Tokens are model calls' and `browse` calls' together, and
 * `cost_usd` is the known cost. Each `*_reports` field counts the messages that leave a figure
 * short: on a subscription, which has no price; with no known price; with part of their tokens;
 * and with none of them.
 */
export type DailyUsageCounts = Omit<GuildDailyUsageRow, "guild_id" | "day" | "updated_at" | "cost_usd"> & {
  cost_usd: number;
};

/** The counts of a day on which nothing was used. */
export const NO_DAILY_USAGE: DailyUsageCounts = {
  input_tokens: 0,
  output_tokens: 0,
  cost_usd: 0,
  failed_runs: 0,
  subscription_reports: 0,
  unpriced_reports: 0,
  partial_reports: 0,
  missing_token_reports: 0,
};

/** Where the cost a message's metadata records comes from; undefined when it names no source, as a `browse` result's. */
function recordedCostSource(metadata: UsageMetadata): CostSource | undefined {
  if (metadata.usage !== undefined) {
    return metadata.cost_source;
  }
  return (metadata.image_usage ?? metadata.video_usage)?.cost_source;
}

/**
 * What a message's metadata adds to its guild's day, or null when it reports no usage and no missing
 * tokens. Only a harness turn says its tokens are missing, and every harness turn runs on the
 * operator's subscription, so such a message is a subscription report too.
 */
export function dailyUsageContribution(metadata: UsageMetadata): DailyUsageCounts | null {
  const delta = usageDelta(metadata);
  if (delta === null) {
    return metadata.usage_extent === "none"
      ? { ...NO_DAILY_USAGE, subscription_reports: 1, missing_token_reports: 1 }
      : null;
  }
  const source = recordedCostSource(metadata);
  const isSubscription = source === "subscription";
  const isUnpriced = source === "unavailable";
  return {
    ...NO_DAILY_USAGE,
    // Cache reads are part of input_tokens.
    input_tokens: delta.input_tokens + delta.browser_input_tokens,
    output_tokens: delta.output_tokens + delta.browser_output_tokens,
    cost_usd: isSubscription || isUnpriced ? 0 : delta.cost_usd,
    subscription_reports: Number(isSubscription),
    unpriced_reports: Number(isUnpriced || metadata.browser_usage?.has_unpriced_part === true),
    partial_reports: Number(metadata.usage_extent === "partial"),
  };
}

/** The operation of the run error that records the run's own cancel, not a failure. */
const RUN_CANCEL_OPERATION = "generation.cancelled";

/**
 * The operations of the run errors that do not say how the run ended: what happened to its pending
 * wake-up, and a process of its instance ended for memory, which the turn may outlive.
 */
const PASSED_OVER_OPERATIONS: ReadonlySet<string> = new Set(["wake.cancelled", "memory.full"]);

/**
 * Whether a run that completes with `errors` failed: its last error, those that do not say how
 * it ended left out, is of its latest generation, no older than the newest one its messages name,
 * `lastGeneration`, and is not the run's cancel. A generation can fail before it writes a message.
 * A run whose messages name no generation, null, has only the error's.
 */
export function isTerminalFailure(errors: readonly RunError[], lastGeneration: number | null): boolean {
  const last = errors.findLast((error) => !PASSED_OVER_OPERATIONS.has(error.operation));
  if (last === undefined || last.operation === RUN_CANCEL_OPERATION) {
    return false;
  }
  return lastGeneration === null || last.generation >= lastGeneration;
}

export type UsageCounterRow = InferSelectModel<typeof usageCounters>;

export type OrgMonthlyUsageRow = InferSelectModel<typeof orgMonthlyUsage>;

export async function listUsageCounters(pool: Queryable): Promise<UsageCounterRow[]> {
  const result = await pool.query<UsageCounterRow>(
    `SELECT scope, scope_id, input_tokens, output_tokens,
            cache_read_tokens, cost_usd, calls, browser_input_tokens,
            browser_output_tokens, browser_cost_usd, browser_calls, updated_at
     FROM usage_counters`,
  );
  return result.rows;
}

export async function getUsage(
  pool: Queryable,
  scope: string,
  scopeId: string,
): Promise<UsageCounterRow | null> {
  const result = await pool.query<UsageCounterRow>(
    `SELECT scope, scope_id, input_tokens, output_tokens,
            cache_read_tokens, cost_usd, calls, browser_input_tokens,
            browser_output_tokens, browser_cost_usd, browser_calls, updated_at
     FROM usage_counters WHERE scope = $1 AND scope_id = $2`,
    [scope, scopeId],
  );
  return result.rows[0] ?? null;
}

export async function getOrgMonthlyUsage(
  pool: Queryable,
  orgId: string,
  month: string,
): Promise<OrgMonthlyUsageRow | null> {
  const result = await pool.query<OrgMonthlyUsageRow>(
    `SELECT org_id, month, input_tokens, output_tokens, cache_read_tokens,
            cost_usd, calls, browser_input_tokens, browser_output_tokens,
            browser_cost_usd, browser_calls, studio_builder_runs, updated_at
     FROM org_monthly_usage
     WHERE org_id = $1 AND month = $2`,
    [orgId, month],
  );
  return result.rows[0] ?? null;
}

/**
 * Adds one Studio or Builder generation to this month's count. When `limit` is set, the
 * increment lands only while the count is still below it; `null` means the increment failed
 * the cap (including a limit of 0).
 */
export async function claimMonthlyStudioBuilderRun(
  db: Queryable,
  orgId: string,
  now: Date,
  limit: number | null,
): Promise<number | null> {
  if (limit === 0) {
    return null;
  }
  const result = await db.query<{ studio_builder_runs: number }>(
    `INSERT INTO org_monthly_usage (
       org_id, month, input_tokens, output_tokens, cache_read_tokens,
       cost_usd, calls, browser_input_tokens, browser_output_tokens,
       browser_cost_usd, browser_calls, studio_builder_runs, updated_at
     )
     VALUES ($1, $2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, $3)
     ON CONFLICT (org_id, month) DO UPDATE SET
       studio_builder_runs = org_monthly_usage.studio_builder_runs + 1,
       updated_at = EXCLUDED.updated_at
     WHERE $4::int IS NULL OR org_monthly_usage.studio_builder_runs < $4
     RETURNING studio_builder_runs`,
    [orgId, utcMonth(now), stamp(now), limit],
  );
  const row = result.rows[0] ?? null;
  return row ? row.studio_builder_runs : null;
}

/**
 * Adds a run's usage to its agent, guild, organisation, and the box's counters, to its
 * organisation's month, and to its guild's day. A message that only says its tokens are missing
 * counts in the guild's day alone.
 */
export async function incrementUsage(
  client: pg.PoolClient,
  runId: string,
  metadata: UsageMetadata,
  now: Date,
): Promise<void> {
  const delta = usageDelta(metadata);
  const contribution = dailyUsageContribution(metadata);
  if (contribution === null) {
    return;
  }
  const owners = await client.query<{ agent_id: string; guild_id: string; org_id: string }>(
    `SELECT a.id AS agent_id, a.guild_id, p.org_id
     FROM runs r
     JOIN agents a ON a.id = r.agent_id
     JOIN guilds p ON p.id = a.guild_id
     WHERE r.id = $1`,
    [runId],
  );
  const owner = owners.rows[0] ?? null;
  if (!owner) {
    return;
  }
  if (delta !== null) {
    const scopes: Array<[string, string]> = [
      ["agent", owner.agent_id],
      ["guild", owner.guild_id],
      ["org", owner.org_id],
      [GLOBAL_SCOPE, GLOBAL_SCOPE_ID],
    ];
    await addCounterUsage(client, scopes, delta, now);
    await addMonthlyUsage(client, owner.org_id, delta, now);
  }
  await addDailyUsage(client, owner.guild_id, contribution, now);
}

/**
 * Counts a completed run that ended in failure in the day of the guild its agent is in. The run is
 * marked with it, so it counts once however often it completes.
 */
export async function countTerminalFailure(client: pg.PoolClient, runId: string, now: Date): Promise<void> {
  const found = await client.query<{ errors: RunError[]; last_generation: number | null }>(
    `SELECT r.errors,
            (SELECT MAX((m.metadata->>'generation')::int) FROM messages m WHERE m.run_id = r.id) AS last_generation
     FROM runs r WHERE r.id = $1`,
    [runId],
  );
  const run = found.rows[0];
  if (run === undefined || !isTerminalFailure(run.errors, run.last_generation)) {
    return;
  }
  const marked = await client.query<{ guild_id: string }>(
    `UPDATE runs r
     SET metadata = r.metadata || '{"usage_failure_counted": true}'::jsonb
     FROM agents a
     WHERE r.id = $1 AND a.id = r.agent_id AND NOT (r.metadata ? 'usage_failure_counted')
     RETURNING a.guild_id`,
    [runId],
  );
  const owner = marked.rows[0];
  if (owner !== undefined) {
    await addDailyUsage(client, owner.guild_id, { ...NO_DAILY_USAGE, failed_runs: 1 }, now);
  }
}

/** Adds usage that belongs to no run, such as a Studio or Builder coach's, to the organisation's counters and month. */
export async function incrementOrgUsage(
  pool: Queryable,
  orgId: string,
  metadata: UsageMetadata,
  now: Date,
): Promise<void> {
  const delta = usageDelta(metadata);
  if (delta === null) {
    return;
  }
  await addCounterUsage(
    pool,
    [
      ["org", orgId],
      [GLOBAL_SCOPE, GLOBAL_SCOPE_ID],
    ],
    delta,
    now,
  );
  await addMonthlyUsage(pool, orgId, delta, now);
}

async function addCounterUsage(
  pool: Queryable,
  scopes: Array<[string, string]>,
  delta: UsageDelta,
  now: Date,
): Promise<void> {
  for (const [scope, scopeId] of scopes) {
    await pool.query(
      `INSERT INTO usage_counters (
         scope, scope_id, input_tokens, output_tokens, cache_read_tokens,
         cost_usd, calls, browser_input_tokens, browser_output_tokens,
         browser_cost_usd, browser_calls, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (scope, scope_id) DO UPDATE SET
         input_tokens = usage_counters.input_tokens + EXCLUDED.input_tokens,
         output_tokens = usage_counters.output_tokens + EXCLUDED.output_tokens,
         cache_read_tokens = usage_counters.cache_read_tokens + EXCLUDED.cache_read_tokens,
         cost_usd = usage_counters.cost_usd + EXCLUDED.cost_usd,
         calls = usage_counters.calls + EXCLUDED.calls,
         browser_input_tokens = usage_counters.browser_input_tokens + EXCLUDED.browser_input_tokens,
         browser_output_tokens = usage_counters.browser_output_tokens + EXCLUDED.browser_output_tokens,
         browser_cost_usd = usage_counters.browser_cost_usd + EXCLUDED.browser_cost_usd,
         browser_calls = usage_counters.browser_calls + EXCLUDED.browser_calls,
         updated_at = EXCLUDED.updated_at`,
      [
        scope,
        scopeId,
        delta.input_tokens,
        delta.output_tokens,
        delta.cache_read_tokens,
        delta.cost_usd,
        delta.calls,
        delta.browser_input_tokens,
        delta.browser_output_tokens,
        delta.browser_cost_usd,
        delta.browser_calls,
        stamp(now),
      ],
    );
  }
}

async function addMonthlyUsage(pool: Queryable, orgId: string, delta: UsageDelta, now: Date): Promise<void> {
  await pool.query(
    `INSERT INTO org_monthly_usage (
       org_id, month, input_tokens, output_tokens, cache_read_tokens,
       cost_usd, calls, browser_input_tokens, browser_output_tokens,
       browser_cost_usd, browser_calls, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (org_id, month) DO UPDATE SET
       input_tokens = org_monthly_usage.input_tokens + EXCLUDED.input_tokens,
       output_tokens = org_monthly_usage.output_tokens + EXCLUDED.output_tokens,
       cache_read_tokens = org_monthly_usage.cache_read_tokens + EXCLUDED.cache_read_tokens,
       cost_usd = org_monthly_usage.cost_usd + EXCLUDED.cost_usd,
       calls = org_monthly_usage.calls + EXCLUDED.calls,
       browser_input_tokens = org_monthly_usage.browser_input_tokens + EXCLUDED.browser_input_tokens,
       browser_output_tokens = org_monthly_usage.browser_output_tokens + EXCLUDED.browser_output_tokens,
       browser_cost_usd = org_monthly_usage.browser_cost_usd + EXCLUDED.browser_cost_usd,
       browser_calls = org_monthly_usage.browser_calls + EXCLUDED.browser_calls,
       updated_at = EXCLUDED.updated_at`,
    [
      orgId,
      utcMonth(now),
      delta.input_tokens,
      delta.output_tokens,
      delta.cache_read_tokens,
      delta.cost_usd,
      delta.calls,
      delta.browser_input_tokens,
      delta.browser_output_tokens,
      delta.browser_cost_usd,
      delta.browser_calls,
      stamp(now),
    ],
  );
}

async function addDailyUsage(
  client: pg.PoolClient,
  guildId: string,
  counts: DailyUsageCounts,
  now: Date,
): Promise<void> {
  await client.query(
    `INSERT INTO guild_daily_usage (
       guild_id, day, input_tokens, output_tokens, cost_usd, failed_runs,
       subscription_reports, unpriced_reports, partial_reports, missing_token_reports, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (guild_id, day) DO UPDATE SET
       input_tokens = guild_daily_usage.input_tokens + EXCLUDED.input_tokens,
       output_tokens = guild_daily_usage.output_tokens + EXCLUDED.output_tokens,
       cost_usd = guild_daily_usage.cost_usd + EXCLUDED.cost_usd,
       failed_runs = guild_daily_usage.failed_runs + EXCLUDED.failed_runs,
       subscription_reports = guild_daily_usage.subscription_reports + EXCLUDED.subscription_reports,
       unpriced_reports = guild_daily_usage.unpriced_reports + EXCLUDED.unpriced_reports,
       partial_reports = guild_daily_usage.partial_reports + EXCLUDED.partial_reports,
       missing_token_reports = guild_daily_usage.missing_token_reports + EXCLUDED.missing_token_reports,
       updated_at = EXCLUDED.updated_at`,
    [
      guildId,
      utcDay(now),
      counts.input_tokens,
      counts.output_tokens,
      counts.cost_usd,
      counts.failed_runs,
      counts.subscription_reports,
      counts.unpriced_reports,
      counts.partial_reports,
      counts.missing_token_reports,
      stamp(now),
    ],
  );
}

/** When the box began to count daily usage. */
export async function getDailyUsageStart(db: Queryable): Promise<DailyUsageCollectionRow["started_at"]> {
  const result = await db.query<Pick<DailyUsageCollectionRow, "started_at">>(
    `SELECT started_at FROM daily_usage_collection`,
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new RowMissing("daily usage collection start is missing");
  }
  return row.started_at;
}

/** Several guilds' usage on one UTC date, summed; a sum of costs is its decimal text. */
export type DailyUsageSumRow = Omit<GuildDailyUsageRow, "guild_id" | "updated_at">;

/** The usage of the guilds `guildIds` together, by UTC date from `firstDay` to `lastDay`; a date with none has no row. */
export async function sumDailyUsage(
  db: Queryable,
  guildIds: readonly string[],
  firstDay: string,
  lastDay: string,
): Promise<DailyUsageSumRow[]> {
  const result = await db.query<DailyUsageSumRow>(
    `SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
            SUM(d.input_tokens)::bigint AS input_tokens,
            SUM(d.output_tokens)::bigint AS output_tokens,
            SUM(d.cost_usd) AS cost_usd,
            SUM(d.failed_runs)::bigint AS failed_runs,
            SUM(d.subscription_reports)::bigint AS subscription_reports,
            SUM(d.unpriced_reports)::bigint AS unpriced_reports,
            SUM(d.partial_reports)::bigint AS partial_reports,
            SUM(d.missing_token_reports)::bigint AS missing_token_reports
     FROM guild_daily_usage d
     WHERE d.guild_id = ANY($1::text[]) AND d.day BETWEEN $2::date AND $3::date
     GROUP BY d.day
     ORDER BY d.day`,
    [guildIds, firstDay, lastDay],
  );
  return result.rows;
}

export async function deleteGuildUsage(client: pg.PoolClient, guildId: string): Promise<void> {
  const agents = await client.query<{ id: string }>(`SELECT id FROM agents WHERE guild_id = $1`, [
    guildId,
  ]);
  const ids = agents.rows.map((row) => row.id);
  await client.query(
    `DELETE FROM usage_counters
     WHERE (scope = 'guild' AND scope_id = $1)
        OR (scope = 'agent' AND scope_id = ANY($2::text[]))`,
    [guildId, ids],
  );
}
