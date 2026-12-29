import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunError } from "../../src/db/schema/index.js";
import {
  dailyUsageContribution,
  isTerminalFailure,
  NO_DAILY_USAGE,
  utcDay,
  type DailyUsageSumRow,
} from "../../src/db/usage.js";
import { dailySeries, TREND_DAYS, utcDayBefore } from "../../src/usage/daily.js";

const media = { model: "openrouter/google/banana", input_tokens: 12, output_tokens: 400, cost_usd: 0.04 };

const browse = {
  model: "browser-model",
  jev_input_tokens: 100,
  jev_output_tokens: 5,
  jev_cost_usd: 0.01,
  llm_input_tokens: 900,
  llm_output_tokens: 80,
  llm_cost_usd: 0.03,
  cost_usd: 0.04,
};

function runError(operation: string, generation: number): RunError {
  return { at: "2026-12-25T10:00:00.000Z", generation, operation, error_type: "Error", message: "stopped" };
}

function sumRow(day: string, counts: Partial<DailyUsageSumRow> = {}): DailyUsageSumRow {
  return { ...NO_DAILY_USAGE, cost_usd: "0", ...counts, day };
}

test("a model call adds its tokens with its cache reads counted once, and its known cost", () => {
  assert.deepEqual(
    dailyUsageContribution({
      usage: { input_tokens: 100, output_tokens: 40, cache_read_tokens: 20 },
      cost_usd: 0.25,
      cost_source: "provider",
    }),
    { ...NO_DAILY_USAGE, input_tokens: 100, output_tokens: 40, cost_usd: 0.25 },
  );
});

test("a partial subscription turn adds the tokens it reported, and no cost", () => {
  assert.deepEqual(
    dailyUsageContribution({
      usage: { input_tokens: 50, output_tokens: 0, cache_read_tokens: 0 },
      cost_usd: 0,
      cost_source: "subscription",
      usage_extent: "partial",
    }),
    { ...NO_DAILY_USAGE, input_tokens: 50, subscription_reports: 1, partial_reports: 1 },
  );
});

test("a turn that reported no tokens adds a missing report and a subscription report, and no tokens or cost", () => {
  assert.deepEqual(dailyUsageContribution({ usage_extent: "none" }), {
    ...NO_DAILY_USAGE,
    subscription_reports: 1,
    missing_token_reports: 1,
  });
});

test("a model call with no known price adds its tokens and an unpriced report", () => {
  assert.deepEqual(
    dailyUsageContribution({
      usage: { input_tokens: 10, output_tokens: 4, cache_read_tokens: 0 },
      cost_usd: 0,
      cost_source: "unavailable",
    }),
    { ...NO_DAILY_USAGE, input_tokens: 10, output_tokens: 4, unpriced_reports: 1 },
  );
});

test("a free model call adds no unpriced report", () => {
  const usage = { input_tokens: 10, output_tokens: 4, cache_read_tokens: 0 };
  assert.equal(dailyUsageContribution({ usage, cost_usd: 0, cost_source: "catalog" })?.unpriced_reports, 0);
});

test("an image and a video add their cost, or an unpriced report when the provider named none", () => {
  const priced = { ...media, cost_source: "provider" as const };
  const unpriced = { ...media, cost_usd: 0, cost_source: "unavailable" as const };
  const tokens = { input_tokens: 12, output_tokens: 400 };
  assert.deepEqual(dailyUsageContribution({ image_usage: priced }), { ...NO_DAILY_USAGE, ...tokens, cost_usd: 0.04 });
  assert.deepEqual(dailyUsageContribution({ image_usage: unpriced }), { ...NO_DAILY_USAGE, ...tokens, unpriced_reports: 1 });
  assert.deepEqual(dailyUsageContribution({ video_usage: priced }), { ...NO_DAILY_USAGE, ...tokens, cost_usd: 0.04 });
  assert.deepEqual(dailyUsageContribution({ video_usage: unpriced }), { ...NO_DAILY_USAGE, ...tokens, unpriced_reports: 1 });
});

test("a browse call adds the browsing service's and the model's tokens, and the part of its cost that is known", () => {
  const counted = { ...NO_DAILY_USAGE, input_tokens: 1000, output_tokens: 85, cost_usd: 0.04 };
  assert.deepEqual(dailyUsageContribution({ browser_usage: browse }), counted);
  assert.deepEqual(dailyUsageContribution({ browser_usage: { ...browse, has_unpriced_part: true } }), {
    ...counted,
    unpriced_reports: 1,
  });
});

test("a message without usage adds nothing", () => {
  assert.equal(dailyUsageContribution({}), null);
});

test("a run whose latest generation ended on an error failed", () => {
  assert.equal(isTerminalFailure([runError("llm.complete", 1)], 1), true);
  assert.equal(isTerminalFailure([runError("llm.complete", 1), runError("generation.interrupted", 2)], 2), true);
});

test("a run whose latest generation failed before it wrote a message failed", () => {
  assert.equal(isTerminalFailure([runError("sandbox.ensure", 3)], 2), true);
});

test("a run whose messages name no generation is judged by its last error", () => {
  assert.equal(isTerminalFailure([runError("sandbox.ensure", 1)], null), true);
});

test("a run without errors did not fail", () => {
  assert.equal(isTerminalFailure([], 1), false);
  assert.equal(isTerminalFailure([], null), false);
});

test("a cancelled run did not fail", () => {
  assert.equal(isTerminalFailure([runError("generation.cancelled", 1)], 1), false);
  assert.equal(isTerminalFailure([runError("generation.cancelled", 1), runError("wake.cancelled", 1)], 1), false);
});

test("a run that ended on a cap failed, whether or not its pending wake-up was cancelled after", () => {
  for (const cap of ["generation.max_tool_calls", "generation.max_input_tokens"]) {
    assert.equal(isTerminalFailure([runError(cap, 1)], 1), true);
    assert.equal(isTerminalFailure([runError(cap, 1), runError("wake.cancelled", 1)], 1), true);
  }
});

test("a run whose only error is its wake-up's cancel did not fail", () => {
  assert.equal(isTerminalFailure([runError("wake.cancelled", 1)], 1), false);
  assert.equal(isTerminalFailure([runError("wake.cancelled", 1)], null), false);
});

test("a process ended for memory does not say how the run ended: the error before it decides", () => {
  assert.equal(isTerminalFailure([runError("memory.full", 1)], 1), false);
  assert.equal(isTerminalFailure([runError("harness.failed", 1), runError("memory.full", 1)], 1), true);
  assert.equal(isTerminalFailure([runError("generation.cancelled", 1), runError("memory.full", 1)], 1), false);
});

test("a run whose later generation succeeded recovered from its error", () => {
  assert.equal(isTerminalFailure([runError("llm.complete", 1)], 2), false);
  assert.equal(isTerminalFailure([runError("llm.complete", 1), runError("wake.cancelled", 2)], 2), false);
});

test("the UTC date changes at UTC midnight", () => {
  assert.equal(utcDay(new Date("2026-12-24T23:59:59.999Z")), "2026-12-24");
  assert.equal(utcDay(new Date("2026-12-25T00:00:00.000Z")), "2026-12-25");
  assert.equal(utcDay(new Date("2026-12-25T01:00:00.000+02:00")), "2026-12-24");
  assert.equal(utcDayBefore("2026-03-01", 1), "2026-02-28");
  assert.equal(utcDayBefore("2027-01-01", 1), "2026-12-31");
});

test("a trend is thirty ascending dates that end today, the only one in progress", () => {
  const days = dailySeries([], "2026-01-01 00:00:00+00", "2026-12-25");
  assert.equal(days.length, TREND_DAYS);
  assert.equal(TREND_DAYS, 30);
  assert.equal(days[0]?.date, "2026-11-26");
  assert.equal(days.at(-1)?.date, "2026-12-25");
  const dates = days.map((day) => day.date);
  assert.deepEqual(dates, [...new Set(dates)].sort());
  assert.deepEqual(days.filter((day) => day.in_progress).map((day) => day.date), ["2026-12-25"]);
});

test("dates before counting began have no figures, its own date is partial, and later idle ones are zero", () => {
  const rows = [
    sumRow("2026-12-22", { input_tokens: 9 }),
    sumRow("2026-12-23", { input_tokens: 5, cost_usd: "0.1000000000001", failed_runs: 2 }),
  ];
  const byDate = new Map(dailySeries(rows, "2026-12-23 23:59:59.999999+00", "2026-12-25").map((day) => [day.date, day]));
  assert.deepEqual(byDate.get("2026-12-22"), {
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
  });
  assert.deepEqual(byDate.get("2026-12-23"), {
    ...NO_DAILY_USAGE,
    date: "2026-12-23",
    in_progress: false,
    coverage: "partial",
    input_tokens: 5,
    cost_usd: 0.1,
    failed_runs: 2,
  });
  assert.deepEqual(byDate.get("2026-12-24"), { ...NO_DAILY_USAGE, date: "2026-12-24", in_progress: false, coverage: "complete" });
});

test("the date counting began is its UTC date, whatever offset it is written in", () => {
  const days = dailySeries([], "2026-12-25 01:30:00+02", "2026-12-25");
  assert.equal(days.at(-2)?.coverage, "partial");
  assert.equal(days.at(-1)?.coverage, "complete");
});

test("on the day counting began, today is both partial and in progress", () => {
  const today = dailySeries([], "2026-12-25 00:00:00+00", "2026-12-25").at(-1);
  assert.deepEqual([today?.coverage, today?.in_progress], ["partial", true]);
});
