import assert from "node:assert/strict";
import { test } from "node:test";
import type { UsageDay, UsageDayCounts } from "../../api/types/org";
import {
  collectionStartLabel,
  dayStatus,
  failedRunsChart,
  spendChart,
  spendText,
  tokensChart,
  tokenText,
  utcDateLabel,
} from "./usageTrend";

const idle: UsageDayCounts = {
  input_tokens: 0,
  output_tokens: 0,
  cost_usd: 0,
  failed_runs: 0,
  subscription_reports: 0,
  unpriced_reports: 0,
  partial_reports: 0,
  missing_token_reports: 0,
};

function countedDay(date: string, counts: Partial<UsageDayCounts> = {}): UsageDay {
  return { date, in_progress: false, coverage: "complete", ...idle, ...counts };
}

const unavailable: UsageDay = {
  date: "2026-12-22",
  in_progress: false,
  coverage: "unavailable",
  input_tokens: null,
  output_tokens: null,
  cost_usd: null,
  failed_runs: null,
  subscription_reports: null,
  unpriced_reports: null,
  partial_reports: null,
  missing_token_reports: null,
};

test("tokens read as their count, zero included, when every report is whole", () => {
  assert.equal(tokenText(7, { ...idle, input_tokens: 7 }), "7");
  assert.equal(tokenText(0, idle), "0");
});

test("tokens with a partial report read as a lower bound", () => {
  assert.equal(tokenText(50, { ...idle, input_tokens: 50, partial_reports: 1 }), "at least 50");
});

test("tokens with a missing report read as incomplete, and as not reported when none were", () => {
  assert.equal(
    tokenText(50, { ...idle, input_tokens: 50, missing_token_reports: 1 }),
    "at least 50, incomplete data",
  );
  assert.equal(tokenText(0, { ...idle, missing_token_reports: 2 }), "tokens not reported");
});

test("spend tells a free day from one without a price", () => {
  assert.equal(spendText(idle), "$0");
  assert.equal(spendText({ ...idle, cost_usd: 1.5 }), "$1.50");
  assert.equal(spendText({ ...idle, unpriced_reports: 2 }), "price unavailable for 2 calls");
  assert.equal(spendText({ ...idle, subscription_reports: 3 }), "no subscription price for 3 turns");
  assert.equal(
    spendText({ ...idle, cost_usd: 1.5, unpriced_reports: 2, subscription_reports: 3 }),
    "$1.50, price unavailable for 2 calls, no subscription price for 3 turns",
  );
});

test("a turn that reported no tokens has no subscription price, beside the known cost when there is one", () => {
  const missing = { ...idle, subscription_reports: 1, missing_token_reports: 1 };
  assert.equal(spendText(missing), "no subscription price for 1 turn");
  assert.equal(spendText({ ...missing, cost_usd: 0.25 }), "$0.25, no subscription price for 1 turn");
});

test("a day's status says what its figures cover", () => {
  const day = countedDay("2026-12-25");
  assert.equal(dayStatus(unavailable), "Unavailable");
  assert.equal(dayStatus(day), "Complete");
  assert.equal(dayStatus({ ...day, in_progress: true }), "In progress");
  assert.equal(dayStatus({ ...countedDay("2026-12-25"), ...idle, coverage: "partial" }), "Partial day");
  assert.equal(
    dayStatus({ date: "2026-12-25", in_progress: true, coverage: "partial", ...idle }),
    "Partial day, in progress",
  );
});

test("dates read in UTC", () => {
  assert.match(utcDateLabel("2026-12-25"), /25/);
  assert.match(collectionStartLabel("2026-12-25T00:00:00.123456+00:00"), /25.*2026/);
  assert.match(collectionStartLabel("2026-12-24T23:59:59+00:00"), /24.*2026/);
});

test("an unavailable day has no bars and says so, unlike an idle one", () => {
  const { days } = tokensChart([unavailable, countedDay("2026-12-23")]);
  assert.equal(days[0]?.values, null);
  assert.deepEqual(days[0]?.texts, ["Unavailable", "Unavailable"]);
  assert.deepEqual(days[1]?.values, [0, 0]);
  assert.deepEqual(days[1]?.texts, ["0", "0"]);
});

test("the tokens chart is scaled to the highest of in and out, and sums the days with figures", () => {
  const chart = tokensChart([
    unavailable,
    countedDay("2026-12-23", { input_tokens: 30, output_tokens: 4 }),
    countedDay("2026-12-24", { input_tokens: 10, output_tokens: 40, partial_reports: 1 }),
  ]);
  assert.equal(chart.peak, 40);
  assert.equal(chart.summary, "Tokens in: at least 40. Tokens out: at least 44.");
  assert.deepEqual(chart.days.map((day) => day.isIncomplete), [false, false, true]);
  assert.equal(chart.incompleteNote, "Some tokens not reported");
});

test("the spend chart marks the days that hold usage without a price", () => {
  const chart = spendChart([
    countedDay("2026-12-23", { cost_usd: 0.25 }),
    countedDay("2026-12-24", { subscription_reports: 1 }),
    countedDay("2026-12-25", { unpriced_reports: 1 }),
  ]);
  assert.deepEqual(chart.days.map((day) => day.isIncomplete), [false, true, true]);
  assert.equal(chart.peakText, "at least $0.25");
  assert.equal(
    chart.summary,
    "Known spend: $0.25, price unavailable for 1 call, no subscription price for 1 turn.",
  );
});

test("the spend chart marks the days that hold a turn that reported no tokens", () => {
  const missing = { subscription_reports: 1, missing_token_reports: 1 };
  const chart = spendChart([
    countedDay("2026-12-24", missing),
    countedDay("2026-12-25", { ...missing, cost_usd: 0.25 }),
  ]);
  assert.deepEqual(
    chart.days.map((day) => [day.texts, day.isIncomplete]),
    [
      [["no subscription price for 1 turn"], true],
      [["$0.25, no subscription price for 1 turn"], true],
    ],
  );
  assert.equal(chart.incompleteNote, "Some usage has no price");
  assert.equal(chart.summary, "Known spend: $0.25, no subscription price for 2 turns.");
});

test("a peak of nothing known is not a zero", () => {
  const days = [
    countedDay("2026-12-24"),
    countedDay("2026-12-25", { subscription_reports: 1, missing_token_reports: 1 }),
  ];
  assert.equal(tokensChart(days).peakText, "tokens not reported");
  assert.equal(spendChart(days).peakText, "no known spend");
});

test("a peak beside an incomplete day is a lower bound", () => {
  const days = [
    countedDay("2026-12-24", { input_tokens: 123, cost_usd: 1.23 }),
    countedDay("2026-12-25", { subscription_reports: 1, missing_token_reports: 1 }),
  ];
  assert.equal(tokensChart(days).peakText, "at least 123");
  assert.equal(spendChart(days).peakText, "at least $1.23");
});

test("the peak of an idle window is a plain zero", () => {
  const days = [unavailable, countedDay("2026-12-24"), countedDay("2026-12-25")];
  assert.equal(tokensChart(days).peakText, "0");
  assert.equal(spendChart(days).peakText, "$0");
  assert.equal(failedRunsChart(days).peakText, "0");
});

test("the failed runs chart counts failures alone", () => {
  const chart = failedRunsChart([
    countedDay("2026-12-23", { failed_runs: 2, partial_reports: 1, unpriced_reports: 1 }),
    countedDay("2026-12-24", { failed_runs: 1 }),
  ]);
  assert.equal(chart.summary, "Failed runs: 3.");
  assert.equal(chart.incompleteNote, null);
  assert.equal(chart.peak, 2);
  assert.equal(chart.peakText, "2");
});
