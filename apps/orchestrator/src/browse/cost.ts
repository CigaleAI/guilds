import type { CostLine } from "fastbrowse";
import type { BrowserUsageMetadata } from "../db/schema/index.js";
import { catalogCostUsd } from "../llm/cost.js";
import { writeLog } from "../observability/log.js";

/** The dollars of one cost line: its own when fastbrowse priced it, else the model catalog's for an LLM line; null when neither has a price. */
function lineDollars(model: string, line: CostLine): number | null {
  if (line.dollars !== null) {
    return line.dollars;
  }
  if (line.component === "llm") {
    const usage = { input_tokens: line.input_tokens, output_tokens: line.output_tokens, cache_read_tokens: 0 };
    const cost = catalogCostUsd(model, usage);
    return cost.cost_source === "unavailable" ? null : cost.cost_usd;
  }
  writeLog("warn", `a ${line.component} cost line of ${line.basis} basis has no dollars; it counts 0`, {
    operation: "browse.cost",
  });
  return null;
}

/**
 * What one browse run spent on Jev and on the browser model (`model`), from fastbrowse's cost
 * lines. Browser and proxy lines are not counted, and a line with no known price counts 0 and is
 * marked.
 */
export function browserUsageOf(model: string, lines: readonly CostLine[]): BrowserUsageMetadata {
  const usage: BrowserUsageMetadata = {
    model,
    jev_input_tokens: 0,
    jev_output_tokens: 0,
    jev_cost_usd: 0,
    llm_input_tokens: 0,
    llm_output_tokens: 0,
    llm_cost_usd: 0,
    cost_usd: 0,
  };
  for (const line of lines) {
    if (line.component !== "jev" && line.component !== "llm") {
      continue;
    }
    const dollars = lineDollars(model, line);
    if (dollars === null) {
      usage.has_unpriced_part = true;
    }
    if (line.component === "jev") {
      usage.jev_input_tokens += line.input_tokens;
      usage.jev_output_tokens += line.output_tokens;
      usage.jev_cost_usd += dollars ?? 0;
    } else {
      usage.llm_input_tokens += line.input_tokens;
      usage.llm_output_tokens += line.output_tokens;
      usage.llm_cost_usd += dollars ?? 0;
    }
  }
  usage.cost_usd = usage.jev_cost_usd + usage.llm_cost_usd;
  return usage;
}
