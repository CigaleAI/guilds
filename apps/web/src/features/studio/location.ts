import type { StudioFocus, StudioFocusKind } from "../../api/types/studio";
import { isString, type JsonObject, type JsonValue } from "../../api/wire";
import type { RevealStep } from "../agent/chat/FlowView";

/** The four parts of a session's workspace. */
export type StudioSection = "guild" | "agents" | "state" | "tools";

/** What the inspector shows for one agent. */
export type StudioAgentTab =
  "prompt" | "draft" | "history" | "memory" | "routines" | "scripts" | "versions";

/** The two ways State looks at the guild's notes, tables, scripts and Memory. */
export type StudioStateView = "list" | "references";

/** Which kind of item State's list keeps. */
export type StudioStateKind = "note" | "table" | "script" | "memory";

export const studioStateKinds: readonly StudioStateKind[] = ["note", "table", "script", "memory"];

export type StudioTab = StudioAgentTab | StudioStateView;

/**
 * Where the workspace is looking, carried in the session's URL: the section, the agent (the one
 * inspected in Agents, the filter in State), the tab or view, the item selected in it (a run, a
 * memory version, a routine, a script, a Prompt version, a file, a table, or the topology map's
 * selection), and the step to reveal inside a run.
 */
export type StudioSearch = {
  section: StudioSection;
  agent?: string;
  tab?: StudioTab;
  kind?: StudioStateKind;
  item?: string;
  call?: string;
  seq?: number;
};

export const studioSections: readonly StudioSection[] = ["guild", "agents", "state", "tools"];

export const studioSectionLabel: Record<StudioSection, string> = {
  guild: "Guild",
  agents: "Agents",
  state: "State",
  tools: "Tools",
};

export const studioAgentTabs: readonly StudioAgentTab[] = [
  "prompt",
  "draft",
  "history",
  "memory",
  "routines",
  "scripts",
  "versions",
];

export const studioStateViews: readonly StudioStateView[] = ["list", "references"];

export const studioTabLabel: Record<StudioTab, string> = {
  prompt: "Prompt",
  draft: "Draft",
  history: "History",
  memory: "Memory",
  routines: "Routines",
  scripts: "Scripts",
  versions: "Versions",
  list: "List",
  references: "References",
};

/**
 * The tab an agent opens on when the URL names none it has: the tab holding a request the coach
 * waits on, else Prompt.
 */
export function agentTab(
  requested: StudioTab | undefined,
  waiting: readonly StudioTab[],
  tabs: readonly StudioAgentTab[],
): StudioAgentTab {
  return (
    tabs.find((value) => value === requested) ??
    tabs.find((value) => waiting.includes(value)) ??
    "prompt"
  );
}

/** A value the URL holds for a location's field; the router reads each one as JSON. */
type SearchValue = JsonValue | undefined;

const text = (value: SearchValue): string | undefined =>
  isString(value) && value.trim() ? value.trim() : undefined;

const oneOf = <T extends string>(allowed: readonly T[], value: SearchValue): T | undefined =>
  allowed.find((entry) => entry === text(value));

const parseSeq = (value: SearchValue): number | undefined => {
  const seq = Number(value);
  return value !== undefined && Number.isInteger(seq) && seq >= 0 ? seq : undefined;
};

/** A location whose optional fields may be spelled out as missing. */
type LooseSearch = Pick<StudioSearch, "section"> & {
  [Key in Exclude<keyof StudioSearch, "section">]?: StudioSearch[Key] | undefined;
};

/** Drops the keys whose value is missing, so the URL carries only what is set. */
function compact(search: LooseSearch): StudioSearch {
  const { section, agent, tab, kind, item, call, seq } = search;
  return {
    section,
    ...(agent === undefined ? {} : { agent }),
    ...(tab === undefined ? {} : { tab }),
    ...(kind === undefined ? {} : { kind }),
    ...(item === undefined ? {} : { item }),
    ...(call === undefined ? {} : { call }),
    ...(seq === undefined ? {} : { seq }),
  };
}

/** Each section keeps only the fields it reads. */
const sectionParsers: Record<StudioSection, (search: JsonObject) => LooseSearch> = {
  guild: () => ({ section: "guild" }),
  agents: (search) => {
    const agent = text(search.agent);
    return {
      section: "agents",
      agent,
      tab: agent ? oneOf(studioAgentTabs, search.tab) : undefined,
      item: text(search.item),
      call: agent ? text(search.call) : undefined,
      seq: agent ? parseSeq(search.seq) : undefined,
    };
  },
  state: (search) => ({
    section: "state",
    agent: text(search.agent),
    tab: oneOf(studioStateViews, search.tab),
    kind: oneOf(studioStateKinds, search.kind),
    item: text(search.item),
  }),
  tools: (search) => ({ section: "tools", item: text(search.item) }),
};

/**
 * The location a session's URL names, each field kept only when it holds what it names. A URL
 * without a known section opens the guild's overview.
 */
export function parseStudioSearch(search: JsonObject): StudioSearch {
  const section = oneOf(studioSections, search.section) ?? "guild";
  return compact(sectionParsers[section](search));
}

/** What a link to Studio's start names: the guild to open on, and a run of it to open at. */
export type StudioLandingSearch = {
  guild?: string;
  agent?: string;
  run?: string;
  call?: string;
  seq?: number;
};

/**
 * The start a URL names: its guild, and with the guild the run (its agent and id both) and the
 * step in it.
 */
export function parseStudioLandingSearch(search: JsonObject): StudioLandingSearch {
  const guild = text(search.guild);
  const agent = text(search.agent);
  const run = text(search.run);
  if (!guild) return {};
  if (!agent || !run) return { guild };
  const call = text(search.call);
  const seq = parseSeq(search.seq);
  return {
    guild,
    agent,
    run,
    ...(call === undefined ? {} : { call }),
    ...(seq === undefined ? {} : { seq }),
  };
}

/**
 * Where a session on `guildId` opens from the start: the run the link names, in its agent's
 * History; null when the link names no run of that guild.
 */
export function landingSessionLocation(
  search: StudioLandingSearch,
  guildId: string,
): StudioSearch | null {
  if (search.guild !== guildId || !search.agent || !search.run) return null;
  return runHistoryLocation(search.agent, search.run, {
    ...(search.call === undefined ? {} : { call: search.call }),
    ...(search.seq === undefined ? {} : { seq: search.seq }),
  });
}

/** The step a location reveals in the run it selects: its call, its row, both, or neither. */
export function revealedStep(search: StudioSearch): RevealStep {
  return {
    ...(search.call ? { call: search.call } : {}),
    ...(search.seq !== undefined ? { seq: search.seq } : {}),
  };
}

/** A file opens in State with the file selected; a record opens its table. */
function fileLocation(focus: StudioFocus): StudioSearch {
  const path = focus.display_path ?? "";
  return compact({
    section: "state",
    agent: focus.agent_id ?? undefined,
    tab: "list",
    item: (path && tablePathOf(path)) || path || undefined,
  });
}

/** A record's path names its table, `org/<org>/collections/<name>`; a table's path is its own. */
export function tablePathOf(path: string): string | null {
  const match = /^(org\/[^/]+\/collections\/[^/]+)(\/[^/]+)?$/.exec(path);
  return match?.[1] ?? null;
}

/** A run in its agent's History, opened at the step given. */
export function runHistoryLocation(agentId: string, runId: string, step: RevealStep): StudioSearch {
  return compact({
    section: "agents",
    agent: agentId,
    tab: "history",
    item: runId,
    call: step.call,
    seq: step.seq,
  });
}

function runLocation(focus: StudioFocus): StudioSearch | null {
  if (!focus.agent_id || !focus.run_id) return null;
  return runHistoryLocation(focus.agent_id, focus.run_id, {
    ...(focus.call_id !== null ? { call: focus.call_id } : {}),
    ...(focus.seq !== null ? { seq: focus.seq } : {}),
  });
}

const focusLocations: Record<StudioFocusKind, (focus: StudioFocus) => StudioSearch | null> = {
  run: runLocation,
  issue: runLocation,
  memory_version: (focus) =>
    focus.agent_id
      ? {
          section: "agents",
          agent: focus.agent_id,
          tab: "memory",
          item: focus.revision_id ?? "live",
        }
      : null,
  routine: (focus) =>
    focus.agent_id && focus.schedule_id
      ? { section: "agents", agent: focus.agent_id, tab: "routines", item: focus.schedule_id }
      : null,
  file: fileLocation,
  tool: () => null,
};

/**
 * Where a pin points in the workspace: the run step, memory version, routine, script or file; a
 * tool points nowhere.
 */
export function focusLocation(focus: StudioFocus): StudioSearch | null {
  return focusLocations[focus.kind](focus);
}
