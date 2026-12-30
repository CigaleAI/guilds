/**
 * Shapes of the orchestrator's JSON API for agents and the machines they run on, as the app reads
 * them. Timestamps are ISO-8601 in UTC.
 */

import type { AgentAccess } from "./access";
import type { SecretRef } from "./secrets";

/**
 * Where an agent's turns run: a model on one of the organisation's keys, or its harness on the
 * operator's own subscription. The server states it; a subscription agent stores no model.
 */
export type ModelSource = "key" | "subscription";

export type Agent = {
  id: string;
  guild_id: string;
  name: string;
  focus: string;
  /** `<style>:<seed>` for generated art, or a bare seed for the clay style. */
  avatar_shape: string;
  /** `#rrggbb`. */
  avatar_color: string;
  browser: boolean;
  model_source: ModelSource;
  /** The organisation's machine it runs on. */
  machine_id: string;
  machine: MachineRef;
  /** A run is generating for this agent right now. */
  generating: boolean;
};

export type ThinkingLevel = "none" | "low" | "medium" | "high";

/**
 * A machine's tier: `standard` and `code` have fixed sizes, `custom` is sized by an owner or admin.
 * Which agents a machine takes depends on its size (`agentMinimum` in features/machines).
 */
export type MachineBox = "standard" | "code" | "custom";

/** A machine as an agent payload names it. */
export type MachineRef = { id: string; name: string; box: MachineBox };

/** What ties an agent to a machine: it is on it, or, on another, has its home or a container left there. */
export type MachineTie = "placed" | "home" | "container";

/** An agent tied to a machine, with what it runs there. */
export type MachineAgent = {
  id: string;
  name: string;
  guild_id: string;
  guild_name: string;
  browser: boolean;
  model_source: ModelSource;
  tie: MachineTie;
  /** How many instances it has on this machine: none unless its tie is `placed`. */
  instances: number;
};

/** `GET /api/orgs/:id/machines`: one of the organisation's machines, the agents tied to it, and what they use. */
export type Machine = MachineRef & {
  cpu: number;
  memory_mib: number;
  /** The disk cap in MiB, over every home the machine stores. */
  max_workspace_mib: number;
  /** Every home it stores, as last measured; null before a measure. */
  workspace_mib: number | null;
  /** The disk the homes it stores reserve, each its agent's cap, those in guilds the viewer cannot see included. */
  allocated_workspace_mib: number;
  /** Its planned load: the sum of its agents' minimum CPUs, and of their minimum memory. */
  planned_cpu: number;
  planned_mib: number;
  /** The agents tied to it in guilds the viewer can see. */
  agents: MachineAgent[];
  /** How many of them sit in guilds the viewer cannot see; the planned load counts those on it too. */
  hidden_agents: number;
  /** How many instances the hidden agents have on it. */
  hidden_instances: number;
  /** The harness CLIs its image carries; null before it first started. */
  harnesses: Harness[] | null;
};

/** A machine to create, or the fields to change; `cpu` and `memory_mib` only on custom. */
export type MachineInput = {
  name: string;
  box: MachineBox;
  cpu?: number;
  memory_mib?: number;
  max_workspace_mib?: number;
};

/** The fields to change on one machine. */
export type MachineUpdate = { machineId: string; input: Partial<MachineInput> };

/** The coding CLI a subscription agent runs every turn on. */
export type Harness = "claude-code" | "codex" | "cursor" | "antigravity";

/** The reasoning efforts a harness can run a model at, lowest first. */
export type HarnessEffort =
  "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

/** One model a harness offers. */
export type HarnessCatalogModel = {
  /** What the agent's `harness_model` stores. */
  id: string;
  label: string;
  /** The efforts the model runs at; empty when it takes none. */
  efforts: HarnessEffort[];
  /** The effort a run gets without one set; null leaves it to the harness. */
  default_effort: HarnessEffort | null;
};

/** `GET /api/harnesses`: one harness's listed models, and the efforts any other model takes. */
export type HarnessCatalog = {
  harness: Harness;
  label: string;
  /** False when the box turns the harness off: offered only to an agent already on it. */
  enabled: boolean;
  /** Whether the harness keeps its vendor's own system prompt and reads the agent's as rules beside it. */
  own_prompt: boolean;
  models: HarnessCatalogModel[];
  /** The efforts for the subscription's default model or a custom one; empty when the model name carries it. */
  unlisted_efforts: HarnessEffort[];
};

/** `GET /api/harnesses`: every harness's catalog. */
export type HarnessOffer = { harnesses: HarnessCatalog[] };

export type AgentConfig = {
  /** The `{provider}/{model}` the agent runs on, on a key; null for a subscription agent. */
  model: string | null;
  temperature: number;
  max_tokens: number;
  max_steps: number;
  max_tool_calls: number;
  max_input_tokens: number;
  /** The most wake-ups a run may fire. */
  max_wake_ups: number;
  /** How many minutes one turn of a subscription agent's harness runs before it is stopped. */
  max_turn_minutes: number;
  /**
   * User turns, including the current one, whose tool results stay in the model prompt; null takes
   * the guild's `keep_tool_result_generations`.
   */
  keep_tool_result_generations: number | null;
  max_scripts: number;
  /** The agent home's cap in MiB. A generation will not start while the home is over this. */
  max_workspace_mib: number;
  browser: boolean;
  /** Chrome UI and Accept-Language. Default `en-US`. */
  browser_language: string;
  /** Whether browsing runs through the agent-optimized `browse` tool instead of the step-by-step browser tools. */
  browser_optimized: boolean;
  /** The `{provider}/{model}` the agent-optimized browser plans and reads with; null unless `browser_optimized`. */
  browser_model: string | null;
  /** The `{provider}/{model}` `image_generate` makes images with; null for an agent that makes none. */
  image_model: string | null;
  /** The `{provider}/{model}` `video_generate` makes videos with; null for an agent that makes none. */
  video_model: string | null;
  /** The longest video, in seconds, a `video_generate` call may ask for. */
  max_video_seconds: number;
  /** The harness a subscription agent runs on; null for an agent on a key. */
  harness: Harness | null;
  /** The model the harness runs; null leaves it to the harness's subscription. */
  harness_model: string | null;
  /** The effort the harness runs its model at; null leaves it to the harness. */
  harness_effort: HarnessEffort | null;
  /** The repositories the agent works on, by name, in this order. */
  repositories: string[];
  /** The ones of `repositories` the agent only reads: cloned and fetched, never pushed to. */
  read_only_repositories: string[];
  /** Variable names the agent's commands see, each holding the value of the secret it names. */
  secret_aliases: Record<string, string>;
  scripting: boolean;
  memory: boolean;
  thinking_level: ThinkingLevel;
};

/** One harness's credentials for an agent: the secret that carries a subscription token, and the CLI login. */
export type HarnessCredential = {
  harness: Harness;
  label: string;
  /** The variable the harness reads its subscription token from; null when it takes none. */
  secret: string | null;
  /** The secret that variable reads: the one aliased to it, else its own name; null with `secret`. */
  secret_source: string | null;
  /** Whether `secret_source` reaches the agent. */
  secret_granted: boolean;
  /** Whether an alias replaces a secret named `secret` that also reaches the agent. */
  secret_shadowed: boolean;
  /** What to run in the agent's CLI tab to log in. */
  login: string;
  /** When a check last found a login in the agent's home; null before one did, or once one found none. */
  login_seen_at: string | null;
  /** Whose that login is, as the harness recorded it; null when unknown. */
  login_account: string | null;
};

/** `GET /api/agents/:id/harness`: the agent's harness, and each harness's credentials for it. */
export type AgentHarness = {
  harness: Harness | null;
  /** The model the harness runs; null for its subscription's default. */
  harness_model: string | null;
  /** The effort the harness runs its model at; null for the harness's default. */
  harness_effort: HarnessEffort | null;
  harnesses: HarnessCredential[];
  /** The harness CLIs the runtime image carries; null before the machine first started. */
  machine_harnesses: Harness[] | null;
  /**
   * The repositories the agent's generations clone, by name: those it picks and can use, in its
   * order. A generation fails at start while the agent picks one it cannot use.
   */
  repositories: string[];
  /** The repositories the agent can use, by name: its guild's, and those picked on its GitHub login. */
  usable_repositories: string[];
};

/** `POST /api/agents/:id/harness/check`: what the agent's machine has for a harness, outside a run. */
export type HarnessCheck = {
  installed: boolean;
  version: string | null;
  /** A login in the agent's home, or nothing; a granted secret reaches only a run. */
  credential: "secret" | "login" | null;
  /** Whose the login is, as the harness recorded it; null without one or when unknown. */
  account: string | null;
};

/** One agent with its model settings; `access` is its resolved tools, secrets and grants. */
export type AgentDetail = Agent & {
  /** The untagged group-chat messages it wakes for; empty means its focus stands in. */
  wake_triggers: string;
  config: AgentConfig;
  /** The agent's homes, as last measured; null before a measure. */
  workspace_mib: number | null;
  /** The machine that stores its homes, which it may have left for `machine_id`. */
  home_machine_id: string;
  access: AgentAccess & { secrets: SecretRef[] };
};

/** A new agent of a guild; without `machine_id` it goes on the organisation's only machine. */
export type NewAgent = Pick<Agent, "name" | "focus" | "avatar_shape" | "avatar_color"> & {
  config: AgentConfig;
  machine_id?: string;
};

export type AgentBrief = {
  id: string;
  name: string;
  avatar_shape: string;
  avatar_color: string;
};

/** `agent.routines.changed` or `agent.scripts.changed` on a guild's stream: the agent it names. */
export type AgentChange = { agent_id: string };

/** An agent's lifetime model usage; cost is what providers reported, or catalog rates without it. */
export type AgentUsage = {
  id: string;
  name: string;
  guild_id: string;
  guild_name: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  /** Input plus output; cache reads are counted apart. */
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
  /** The agent's homes, as last measured; null before a measure. */
  workspace_mib: number | null;
  /** The agent's home cap in MiB. */
  max_workspace_mib: number;
  /** The machine that stores the agent's homes: every home on it against its disk cap. */
  machine: { id: string; name: string; workspace_mib: number | null; max_workspace_mib: number };
};

/** A settings save: the whole model config, and the name, machine, focus, wake triggers and look when they change. */
export type AgentSettingsInput = {
  name?: string;
  config: AgentConfig;
  /** The machine to move the agent to; absent keeps it where it is. */
  machine_id?: string;
  focus?: string;
  wake_triggers?: string;
  avatar_shape?: string;
  avatar_color?: string;
};

/**
 * noVNC's RFB connection to an agent's browser desktop, as the viewer the server serves at
 * `/api/agents/:agent_id/browser/vnc` holds it: the parts the clipboard bridge uses.
 */
export type RfbConnection = {
  focus: () => void;
  sendKey: (keysym: number, code: string, down: boolean) => void;
  clipboardPasteFrom: (text: string) => void;
  addEventListener: {
    (type: "clipboard", listener: (event: CustomEvent<{ text?: string }>) => void): void;
    (type: "connect" | "disconnect", listener: () => void): void;
  };
  _clipboardServerCapabilitiesActions?: Record<number, boolean>;
};

/**
 * noVNC's UI module in the browser desktop's viewer: its RFB connection from the time it connects
 * until it disconnects, and whether it is connected.
 */
export type NovncUi = { rfb?: RfbConnection | null; connected?: boolean };

/** Where an instance stands: only a `ready` one takes work. */
export type InstanceState = "provisioning" | "ready" | "removing";

/**
 * What is known of an instance's container: `running` once confirmed, `unknown` after a start or a
 * stop that did not go through, until the container is looked at again.
 */
export type InstanceRuntimeState = "stopped" | "starting" | "running" | "stopping" | "unknown";

/** When a harness check last found a login in an instance's home, and whose it is. */
export type InstanceLogin = { seen_at: string | null; account: string | null };

/** One seat an agent works from: its own home and container, and one generation at a time. */
export type AgentInstance = {
  id: string;
  ordinal: number;
  state: InstanceState;
  runtime: InstanceRuntimeState;
  generating: boolean;
  logins: Partial<Record<Harness, InstanceLogin>>;
  workspace_mib: number | null;
};

/** An agent's instances, lowest ordinal first, and how many its plan allows. */
export type AgentInstances = { instances: AgentInstance[]; max_instances: number };

/** An instance to add: its ordinal, and whether its browser starts with the first instance's profile. */
export type InstanceAddInput = { ordinal: number; copy_logins: boolean };
