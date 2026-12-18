import type { InferSelectModel } from "drizzle-orm";
import type pg from "pg";
import { type Queryable, stamp } from "./pg.js";
import {
  orgMonthlyUsage,
  usageCounters,
  type CompletionMetadata,
  type ReportedToolMetadata,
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

/**
 * The usage a message's metadata records: an assistant message's completion, what an
 * `image_generate` or a `browse` result spent, or what the video a message delivers spent.
 */
export type UsageMetadata = Partial<Pick<CompletionMetadata, "usage" | "cost_usd">> &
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

/** Adds a run's usage to its agent, guild, organisation, and the box's counters, and to its organisation's month. */
export async function incrementUsage(
  client: pg.PoolClient,
  runId: string,
  metadata: UsageMetadata,
  now: Date,
): Promise<void> {
  const delta = usageDelta(metadata);
  if (delta === null) {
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
  const scopes: Array<[string, string]> = [
    ["agent", owner.agent_id],
    ["guild", owner.guild_id],
    ["org", owner.org_id],
    [GLOBAL_SCOPE, GLOBAL_SCOPE_ID],
  ];
  await addCounterUsage(client, scopes, delta, now);
  await addMonthlyUsage(client, owner.org_id, delta, now);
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
