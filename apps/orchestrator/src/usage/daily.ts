import { formatColumnTimestamp } from "../db/codecs.js";
import { NO_DAILY_USAGE, utcDay, type DailyUsageCounts, type DailyUsageSumRow } from "../db/usage.js";
import { roundedCost } from "./index.js";

/** How many UTC dates a usage trend covers, today included. */
export const TREND_DAYS = 30;

const DAY_MS = 86_400_000;

/** A date's figures when nothing was counted yet. */
type UncountedUsage = { [F in keyof DailyUsageCounts]: null };

/**
 * One UTC date of a usage trend. A date before daily counting began is `unavailable` and has no
 * figures; the date it began on is `partial`; a later one is `complete`, all zero when idle.
 */
export type UsageTrendDay = { date: string; in_progress: boolean } & (
  | ({ coverage: "unavailable" } & UncountedUsage)
  | ({ coverage: "partial" | "complete" } & DailyUsageCounts)
);

/** The usage of the last `TREND_DAYS` UTC dates, oldest first, and when daily counting began. */
export type UsageTrend = { collection_started_at: string; days: UsageTrendDay[] };

const UNCOUNTED: UncountedUsage = {
  input_tokens: null,
  output_tokens: null,
  cost_usd: null,
  failed_runs: null,
  subscription_reports: null,
  unpriced_reports: null,
  partial_reports: null,
  missing_token_reports: null,
};

/** The UTC date `days` days before `day`. */
export function utcDayBefore(day: string, days: number): string {
  return utcDay(new Date(Date.parse(day) - days * DAY_MS));
}

/** The figures of a counted date, from its row; zeros when it has none. */
function countedUsage(row: DailyUsageSumRow | undefined): DailyUsageCounts {
  if (row === undefined) {
    return NO_DAILY_USAGE;
  }
  const { day: _day, cost_usd, ...counts } = row;
  return { ...counts, cost_usd: roundedCost(Number(cost_usd)) };
}

/** The `TREND_DAYS` UTC dates up to `today`, oldest first, with the figures of `rows`; counting began at `collectionStart`. */
export function dailySeries(rows: readonly DailyUsageSumRow[], collectionStart: string, today: string): UsageTrendDay[] {
  const rowByDay = new Map(rows.map((row) => [row.day, row]));
  const startDay = utcDay(new Date(formatColumnTimestamp(collectionStart)));
  return Array.from({ length: TREND_DAYS }, (_, index): UsageTrendDay => {
    const date = utcDayBefore(today, TREND_DAYS - 1 - index);
    const in_progress = date === today;
    if (date < startDay) {
      return { date, in_progress, coverage: "unavailable", ...UNCOUNTED };
    }
    const coverage = date === startDay ? "partial" : "complete";
    return { date, in_progress, coverage, ...countedUsage(rowByDay.get(date)) };
  });
}
