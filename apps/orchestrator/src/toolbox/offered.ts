import { BROWSER_TOOLS, OPTIMIZED_BROWSER_TOOLS } from "./browser.js";
import { IMAGE_TOOL } from "./image.js";
import { SCHEDULE_TOOLS } from "../seed/catalog.js";
import { SCRIPT_TOOLS } from "./script.js";
import { VIDEO_TOOL } from "../videos/rules.js";

// Which native tools a run offers: the names the bindings turn on, less the
// ones the agent's switches withhold, plus the tools its switches add. With the
// browser on, the run offers the step-by-step browser tools, or `browse` and
// `browser_eval` when the agent-optimized browser is on. With an image model
// set, the run offers `image_generate`, and with a video model `video_generate`.

/** The agent's switches that change which native tools a run offers; one left out is the default. */
export type ToolSwitches = {
  browser?: boolean;
  /** Whether the browser offers `browse` in place of the step-by-step tools; only read with `browser` on. */
  browserOptimized?: boolean;
  /** Whether the agent has an image model, which offers `image_generate`. */
  imageModel?: boolean;
  /** Whether the agent has a video model, which offers `video_generate`. */
  videoModel?: boolean;
  scripting?: boolean;
  memory?: boolean;
  schedules?: boolean;
  direct?: boolean;
};

/** The tools the agent's switches offer, whatever the bindings say: the browser's in either mode, `image_generate`, and `video_generate`. */
const SWITCH_TOOLS: ReadonlySet<string> = new Set<string>([...BROWSER_TOOLS, ...OPTIMIZED_BROWSER_TOOLS, IMAGE_TOOL, VIDEO_TOOL]);

function isHiddenByOfferedFlag(name: string, options: ToolSwitches): boolean {
  const gates: Array<[boolean, readonly string[]]> = [
    [options.scripting !== false, SCRIPT_TOOLS],
    [options.memory !== false, ["memory_write"]],
    [Boolean(options.schedules), SCHEDULE_TOOLS],
    [Boolean(options.direct), ["secret_request"]],
  ];
  return gates.some(([allowed, tools]) => !allowed && tools.includes(name));
}

function offeredNativeNames(names: string[], options: ToolSwitches): string[] {
  return names.filter((name) => {
    if (name === "report_issue" || SWITCH_TOOLS.has(name)) {
      return false;
    }
    return !isHiddenByOfferedFlag(name, options);
  });
}

/** The browser tools the switches offer: none with the browser off, else those of its mode. */
function browserToolNames(options: ToolSwitches): readonly string[] {
  if (!options.browser) {
    return [];
  }
  return options.browserOptimized ? OPTIMIZED_BROWSER_TOOLS : BROWSER_TOOLS;
}

/** The tools the switches offer: the browser's, then `image_generate` with an image model set and `video_generate` with a video model set. */
function switchToolNames(options: ToolSwitches): readonly string[] {
  return [
    ...browserToolNames(options),
    ...(options.imageModel ? [IMAGE_TOOL] : []),
    ...(options.videoModel ? [VIDEO_TOOL] : []),
  ];
}

// The browser tools and `image_generate` follow the agent's settings, not bindings.
export function offeredToolNames(names: string[], options: ToolSwitches = {}): string[] {
  const offered = offeredNativeNames(names, options);
  for (const name of switchToolNames(options)) {
    if (!offered.includes(name)) {
      offered.push(name);
    }
  }
  offered.push("report_issue");
  return offered;
}
