import type { UsageDay, UsageDayCounts } from "../../api/types/org";
import { formatCost, isoTime } from "../../app/format";

const count = new Intl.NumberFormat();
const monthAndDay = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const monthDayAndYear = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

/** A day that has figures. */
type CountedDay = Extract<UsageDay, UsageDayCounts>;

/** One measure a chart draws: its name, the colour of its bars, its figure for a day, and that figure in words. */
type TrendSeries = {
  label: string;
  tone: "input" | "output" | "spend" | "failures";
  value: (counts: UsageDayCounts) => number;
  text: (counts: UsageDayCounts) => string;
};

/** A day as a chart and its table show it; `values` and `texts` follow the chart's series, and `values` is null when the day has no figures. */
export type TrendChartDay = {
  date: string;
  label: string;
  status: string;
  values: number[] | null;
  texts: string[];
  isIncomplete: boolean;
  isInProgress: boolean;
};

export type TrendChart = {
  title: string;
  series: Pick<TrendSeries, "label" | "tone">[];
  days: TrendChartDay[];
  /** The highest value of any day, which the bars are scaled to; 0 when nothing was counted. */
  peak: number;
  /** The peak in words: a lower bound when a day is incomplete, and never a zero then. */
  peakText: string;
  /** Each series over every day with figures. */
  summary: string;
  /** What an incomplete day's mark means; null when no day has one. */
  incompleteNote: string | null;
};

function isCounted(day: UsageDay): day is CountedDay {
  return day.coverage !== "unavailable";
}

/** A UTC date, `YYYY-MM-DD`, as "Dec 25". */
export function utcDateLabel(date: string): string {
  return monthAndDay.format(new Date(date));
}

/** The UTC date of a timestamp, as "Dec 25, 2026". */
export function collectionStartLabel(timestamp: string): string {
  return monthDayAndYear.format(new Date(isoTime(timestamp)));
}

/** A token count, saying when it is a lower bound and when some or all of the tokens were not reported. */
export function tokenText(tokens: number, counts: UsageDayCounts): string {
  const isMissing = counts.missing_token_reports > 0;
  if (isMissing && counts.partial_reports === 0 && counts.input_tokens + counts.output_tokens === 0) {
    return "tokens not reported";
  }
  if (isMissing) return `at least ${count.format(tokens)}, incomplete data`;
  return counts.partial_reports > 0 ? `at least ${count.format(tokens)}` : count.format(tokens);
}

function countOf(value: number, noun: string): string {
  return `${count.format(value)} ${noun}${value === 1 ? "" : "s"}`;
}

/** The known cost, and what has no price beside it; "$0" only when every use had a price. */
export function spendText(counts: UsageDayCounts): string {
  const gaps = [
    ...(counts.unpriced_reports > 0
      ? [`price unavailable for ${countOf(counts.unpriced_reports, "call")}`]
      : []),
    ...(counts.subscription_reports > 0
      ? [`no subscription price for ${countOf(counts.subscription_reports, "turn")}`]
      : []),
  ];
  const known = counts.cost_usd > 0 || gaps.length === 0 ? [formatCost(counts.cost_usd)] : [];
  return [...known, ...gaps].join(", ");
}

/** How much of the day its figures cover. */
export function dayStatus(day: UsageDay): string {
  if (day.coverage === "unavailable") return "Unavailable";
  if (day.coverage === "partial") return day.in_progress ? "Partial day, in progress" : "Partial day";
  return day.in_progress ? "In progress" : "Complete";
}

function sumCounts(days: CountedDay[]): UsageDayCounts {
  const total: UsageDayCounts = {
    input_tokens: 0,
    output_tokens: 0,
    cost_usd: 0,
    failed_runs: 0,
    subscription_reports: 0,
    unpriced_reports: 0,
    partial_reports: 0,
    missing_token_reports: 0,
  };
  for (const day of days) {
    total.input_tokens += day.input_tokens;
    total.output_tokens += day.output_tokens;
    total.cost_usd += day.cost_usd;
    total.failed_runs += day.failed_runs;
    total.subscription_reports += day.subscription_reports;
    total.unpriced_reports += day.unpriced_reports;
    total.partial_reports += day.partial_reports;
    total.missing_token_reports += day.missing_token_reports;
  }
  return total;
}

/** The days as a chart of `series` shows them; `isIncomplete` says which days' figures fall short. */
function trendChartDays(
  days: UsageDay[],
  series: TrendSeries[],
  isIncomplete: (counts: UsageDayCounts) => boolean,
): TrendChartDay[] {
  return days.map((day) => ({
    date: day.date,
    label: utcDateLabel(day.date),
    status: dayStatus(day),
    values: isCounted(day) ? series.map((item) => item.value(day)) : null,
    texts: series.map((item) => (isCounted(day) ? item.text(day) : "Unavailable")),
    isIncomplete: isCounted(day) && isIncomplete(day),
    isInProgress: day.in_progress,
  }));
}

function peakOf(days: TrendChartDay[]): number {
  return Math.max(0, ...days.flatMap((day) => day.values ?? []));
}

/** The peak as `format` writes it; when a day is incomplete, "at least" that, or `nothingKnown` for a peak of 0. */
function peakTextOf(
  days: TrendChartDay[],
  format: (value: number) => string,
  nothingKnown: string,
): string {
  const peak = peakOf(days);
  if (!days.some((day) => day.isIncomplete)) return format(peak);
  return peak > 0 ? `at least ${format(peak)}` : nothingKnown;
}

function summaryOf(days: UsageDay[], series: TrendSeries[]): string {
  const total = sumCounts(days.filter(isCounted));
  return series.map((item) => `${item.label}: ${item.text(total)}.`).join(" ");
}

/** Tokens in and out by day. */
export function tokensChart(days: UsageDay[]): TrendChart {
  const series: TrendSeries[] = [
    {
      label: "Tokens in",
      tone: "input",
      value: (counts) => counts.input_tokens,
      text: (counts) => tokenText(counts.input_tokens, counts),
    },
    {
      label: "Tokens out",
      tone: "output",
      value: (counts) => counts.output_tokens,
      text: (counts) => tokenText(counts.output_tokens, counts),
    },
  ];
  const chartDays = trendChartDays(
    days,
    series,
    (counts) => counts.partial_reports > 0 || counts.missing_token_reports > 0,
  );
  return {
    title: "Tokens",
    series,
    days: chartDays,
    peak: peakOf(chartDays),
    peakText: peakTextOf(chartDays, count.format, "tokens not reported"),
    summary: summaryOf(days, series),
    incompleteNote: chartDays.some((day) => day.isIncomplete) ? "Some tokens not reported" : null,
  };
}

/** The known cost by day. */
export function spendChart(days: UsageDay[]): TrendChart {
  const series: TrendSeries[] = [
    { label: "Known spend", tone: "spend", value: (counts) => counts.cost_usd, text: spendText },
  ];
  const chartDays = trendChartDays(
    days,
    series,
    (counts) => counts.unpriced_reports > 0 || counts.subscription_reports > 0,
  );
  return {
    title: "Known spend (USD)",
    series,
    days: chartDays,
    peak: peakOf(chartDays),
    peakText: peakTextOf(chartDays, formatCost, "no known spend"),
    summary: summaryOf(days, series),
    incompleteNote: chartDays.some((day) => day.isIncomplete) ? "Some usage has no price" : null,
  };
}

/** Failed runs by day. */
export function failedRunsChart(days: UsageDay[]): TrendChart {
  const series: TrendSeries[] = [
    {
      label: "Failed runs",
      tone: "failures",
      value: (counts) => counts.failed_runs,
      text: (counts) => count.format(counts.failed_runs),
    },
  ];
  const chartDays = trendChartDays(days, series, () => false);
  const peak = peakOf(chartDays);
  return {
    title: "Failed runs",
    series,
    days: chartDays,
    peak,
    peakText: count.format(peak),
    summary: summaryOf(days, series),
    incompleteNote: null,
  };
}
