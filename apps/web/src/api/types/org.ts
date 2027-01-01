import type { AgentBrief } from "./agents";
import type { IssueSeverity } from "./issues";

/**
 * Shapes of the orchestrator's JSON API for the operator, the organisation and its members, as the
 * app reads them. Timestamps are ISO-8601 in UTC.
 */

export type User = {
  id: string;
  name: string;
  email: string | null;
  image: string | null;
  timezone: string | null;
  /** Identity colour, a 6-digit hex; null until they choose one. */
  color: string | null;
  /** The least severe issue the operator is alerted to: counted in their Inbox, chimed and notified. */
  issue_alert_severity: IssueSeverity;
  created_at: string;
  updated_at: string;
  /** An owner of the platform organisation: the Admin page and the platform routes answer them. */
  platform_admin: boolean;
};

/** The signed-in operator's own settings to change; a field left out keeps its value. */
export type ProfileChanges = {
  name?: string;
  timezone?: string | null;
  color?: string | null;
  issue_alert_severity?: IssueSeverity;
};

export type OrgRole = "owner" | "admin" | "member";

export type Org = {
  id: string;
  name: string;
  slug: string;
  created_at: string;
  updated_at: string;
  /** The largest shared file the organisation stores, in MiB. */
  max_file_mib: number;
  /** The byte cap a tool result of the organisation's runs is cut at, unless its tool or connector has one of its own. */
  tool_result_max_bytes: number;
  role: OrgRole;
};

/** An organisation's new name, slug, largest shared file, and tool result limit. */
export type OrgInput = Pick<Org, "name" | "slug" | "max_file_mib" | "tool_result_max_bytes">;

export type UsageTotals = {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  total_tokens: number;
  cost_usd: number;
  calls: number;
  /** Tokens `browse` calls spent: the browsing service's and the model it drove the page with. */
  browser_input_tokens: number;
  browser_output_tokens: number;
  /** What `browse` calls cost; also counted in `cost_usd`. */
  browser_cost_usd: number;
  /** `browse` calls, counted apart from model calls. */
  browser_calls: number;
  updated_at: string | null;
};

export type OrgMember = {
  user_id: string;
  name: string;
  image: string | null;
  /** Identity colour, a 6-digit hex; null until they choose one. */
  color: string | null;
  role: OrgRole;
  created_at: string;
};

/** A user added to the organisation by their @name, with the role they get. */
export type NewMember = { name: string; role: OrgRole };

/** A member's new role. */
export type MemberRoleChange = { userId: string; role: OrgRole };

/** One organisation's usage by guild and agent, with the coach and deleted guilds as rows of their own. */
export type OrgUsage = UsageTotals & {
  id: string;
  name: string;
  slug: string;
  studio: UsageTotals | null;
  builder: UsageTotals | null;
  archived: UsageTotals | null;
  guilds: (UsageTotals & { id: string; name: string; agents: (UsageTotals & AgentBrief)[] })[];
};

/**
 * What a day of the usage trend counts. Tokens are model and `browse` calls' together, `cost_usd` is
 * the known cost, and each `*_reports` field counts the messages that leave a figure short: on a
 * subscription, with no known price, with part of their tokens, and with none of them.
 */
export type UsageDayCounts = {
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  failed_runs: number;
  subscription_reports: number;
  unpriced_reports: number;
  partial_reports: number;
  missing_token_reports: number;
};

/**
 * One UTC date of the usage trend, `YYYY-MM-DD`: without figures before the server began to count
 * daily usage, `partial` on the date it began.
 */
export type UsageDay = { date: string; in_progress: boolean } & (
  | ({ coverage: "unavailable" } & { [F in keyof UsageDayCounts]: null })
  | ({ coverage: "partial" | "complete" } & UsageDayCounts)
);

/** The usage of the guilds the operator can see over the last 30 UTC dates, oldest first, and when daily counting began. */
export type UsageTrend = { collection_started_at: string; days: UsageDay[] };
