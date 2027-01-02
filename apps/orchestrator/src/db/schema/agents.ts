/** Agents, their runs, messages and wake-ups, the guild group chat, routines, and issues. */
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  type PgTableExtraConfigValue,
  smallint,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { Type, type Static } from "typebox";
import { sql } from "drizzle-orm";
import type { FunctionTool } from "../../lib/tool-schema.js";
import type { InstanceId } from "../../lib/instance-ids.js";
import { timestamptz } from "./columns.js";
import type { ToolInputSchema } from "./connectors.js";
import type { MediaUsageMetadata, MessageMetadata, MessagePayload } from "./messages.js";
import { guilds, machines, orgs, users } from "./organisations.js";

/**
 * A random wake window: every day, between `start` and `end` local time in
 * `timezone`, the routine wakes at random instants, aiming for `max_wakes`
 * wake-ups. `end` earlier than `start` spans midnight.
 */
export type WakeWindow = {
  timezone: string;
  start: string;
  end: string;
  max_wakes: number;
};

/** The coding harnesses a subscription agent runs every turn on. */
export const HARNESSES = ["claude-code", "codex", "cursor", "antigravity"] as const;
export type Harness = (typeof HARNESSES)[number];

/** The reasoning efforts a harness can run a model at, lowest first. */
export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type Effort = (typeof EFFORTS)[number];

export const THINKING_LEVELS = ["none", "low", "medium", "high"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** What `agents.harness_logins` records per harness: when a check last found a login, and whose it is. */
export type HarnessLogin = { seen_at: string | null; account: string | null };
export type HarnessLogins = Partial<Record<Harness, HarnessLogin>>;

/** An agent's settings, as `agents.config` stores them: every key present. */
export type AgentConfig = {
  /** The `{provider}/{model}` the agent's turns run on, on a key of its organisation; null for a subscription agent. */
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
   * How many user turns, including the current one, keep full tool results in the model prompt;
   * null takes the guild's `keep_tool_result_generations`.
   */
  keep_tool_result_generations: number | null;
  max_scripts: number;
  max_workspace_mib: number;
  browser: boolean;
  browser_language: string;
  /** Whether browsing runs through the agent-optimized `browse` tool instead of the step-by-step browser tools. */
  browser_optimized: boolean;
  /** The `{provider}/{model}` the agent-optimized browser plans and reads with; null unless `browser_optimized`. */
  browser_model: string | null;
  /** The `{provider}/{model}` `image_generate` makes images with, on a key of the organisation; null for an agent that makes none. */
  image_model: string | null;
  /** The `{provider}/{model}` `video_generate` makes videos with, on a key of the organisation; null for an agent that makes none. */
  video_model: string | null;
  /** The longest video, in seconds, a `video_generate` call may ask for. */
  max_video_seconds: number;
  /** The harness a subscription agent runs every turn on; null for an agent on a key. */
  harness: Harness | null;
  /** The model the harness runs; null leaves it to the harness's subscription. */
  harness_model: string | null;
  /** The effort the harness runs its model at; null leaves it to the harness. */
  harness_effort: Effort | null;
  /**
   * The repositories the agent works on, by name, in this order: each one the agent can use (its
   * guild's, or one picked on the GitHub login it clones with).
   */
  repositories: string[];
  /**
   * The repositories of `repositories` the agent only reads: each is cloned and fetched like the
   * others, and the agent is given no means to push to it.
   */
  read_only_repositories: string[];
  /**
   * Variable names the agent's commands see beside the secrets reaching it, each holding the
   * value of the secret it names: `{ CLAUDE_CODE_OAUTH_TOKEN: "BOB_TOKEN" }`. An alias wins over
   * a secret of its own name.
   */
  secret_aliases: Record<string, string>;
  scripting: boolean;
  memory: boolean;
  thinking_level: ThinkingLevel;
};

/**
 * Where an agent's turns run: a model on one of its organisation's keys, or its harness on the
 * operator's own subscription. A subscription agent stores no model.
 */
export type ModelSource = { kind: "key"; model: string } | { kind: "subscription" };

/** The model source an agent's config, or a run's snapshot of it, states: a subscription when it has no model. */
export function modelSourceOf(config: Pick<AgentConfig, "model">): ModelSource {
  return config.model === null ? { kind: "subscription" } : { kind: "key", model: config.model };
}

/** The settings an agent's runs take: its config with every setting it leaves to its guild taken from the guild. */
export type ResolvedAgentConfig = Omit<AgentConfig, "keep_tool_result_generations"> & {
  keep_tool_result_generations: number;
};

/** A secret a run reaches, as its snapshot names it: never its value. */
export type SecretRef = { id: string; name: string; description: string };

/** A tool of a connection a run reaches: its namespaced name and the server's own name for it. */
export type RunMcpTool = { name: string; remote_name: string };

/** A connection a run reaches, with the tools of it the run is offered. */
export type RunMcpConnection = { connection_id: string; server_id: string; slug: string; tools: RunMcpTool[] };

/** A script as a run pins it: the agent's script at the run's start, without its owner. */
export type RunScriptSnapshot = {
  id: string;
  name: string;
  description: string;
  parameters: ToolInputSchema | null;
  source: string;
  source_hash: string;
};

/**
 * `runs.config_snapshot`: the settings a run is created with, whose `model` states its model
 * source as `modelSourceOf` reads it, the tools it is offered (each an OpenAI function schema,
 * passed to the model as is), the connections and secrets it reaches, and the scripts it pins.
 * A generation reads its agent's repositories, and which of them are read-only, from its agent
 * when it starts, as it reads the guild's.
 */
export type RunConfigSnapshot = Omit<
  ResolvedAgentConfig,
  "max_scripts" | "max_workspace_mib" | "repositories" | "read_only_repositories"
> & {
  projection_policy_version: number;
  database: boolean;
  tools: FunctionTool[];
  mcp: RunMcpConnection[];
  secrets: SecretRef[];
  scripts?: RunScriptSnapshot[];
};

/** An entry of `runs.errors`: a generation's failure, its message redacted. */
export type RunError = {
  at: string;
  generation: number;
  operation: string;
  error_type: string;
  message: string;
};

const NullableString = Type.Union([Type.String(), Type.Null()]);

/**
 * One repository's change over one turn of a subscription agent's run, as the turn's end
 * checkpoint reports it: the branch and head commit at the turn's end and at its start, its
 * checkpoints, and their diffstat.
 */
export const RunRepositoryChangeSchema = Type.Object({
  name: Type.String(),
  branch: NullableString,
  head_sha: NullableString,
  start_branch: NullableString,
  start_head_sha: NullableString,
  start_sha: NullableString,
  end_sha: Type.String(),
  files_changed: Type.Integer(),
  insertions: Type.Integer(),
  deletions: Type.Integer(),
});
export type RunRepositoryChange = Static<typeof RunRepositoryChangeSchema>;

/**
 * What one turn of a subscription agent's run changed in its repositories: the call id its
 * checkpoints are kept under, its generation, and each repository it changed.
 */
export type RunTurnChange = { call_id: string; generation: number; repos: RunRepositoryChange[] };

/**
 * A subscription agent's run's latest turn on its harness: the call id its state and log are
 * kept under, the generation it runs, the harness, the session the run's next turn resumes, and
 * the log.
 */
export type RunHarnessTurn = {
  call_id: string;
  generation: number;
  harness: Harness;
  session_id: string | null;
  log_path: string;
  /** Set from before the CLI's start is asked until what came of it is known: it may start yet. */
  launching?: true;
};

/** A note a run's Prompt inlines, as the run's agent read it when the run started. */
export type PromptEmbedSnapshot = {
  display_path: string;
  version: number;
  content_hash: string;
  kind: string;
};

/** Where a run's Prompt came from: its version, hash and path, and what it embeds as the agent may read it. */
export type RunPromptSource = {
  version: number;
  hash: string;
  display_path: string;
  embeds: PromptEmbedSnapshot[];
  collections: string[];
  has_embeds: boolean;
};

/** The tokens a TypeSafe decision spent, as the service reports them. */
export type TypeSafeUsage = { input_tokens?: number; output_tokens?: number };

/** How a group run's recipients were chosen: by tags, by TypeSafe, or by the fallback. */
export type RecipientRouting = {
  source: "tags" | "typesafe" | "low_confidence" | "fallback";
  names: string[];
  reason?: string;
  choice?: string;
  confidence?: number;
  probabilities?: Record<string, number>;
  model?: string;
  usage?: TypeSafeUsage;
};

/** Which group chat messages a run was given, by their seqs, and how they were chosen. */
export type HistoryRouting = {
  source: "limit" | "typesafe" | "fallback";
  seqs: number[];
  reason?: string;
  keep?: Record<string, number>;
  model?: string;
  usage?: TypeSafeUsage;
};

/** How one public message's recipients were chosen: where it sits, the members it selected, and the routing that chose them. */
export type MessageRouting = RecipientRouting & { seq: number; recipient_ids: string[] };

/** The routing of the messages a group run was addressed with, and the one of them the run is linked to. */
export type RunRecipientRouting = { wake_seq: number | null; decisions: MessageRouting[] };

/**
 * The TypeSafe decisions a run was created from. `recipients` is one decision on a run stored
 * before routing was decided for each message.
 */
export type RunTypesafe = { history?: HistoryRouting; recipients?: RunRecipientRouting | RecipientRouting };

/**
 * `runs.metadata`: what the run's writers record about it. Each key is set by the part of the
 * run that knows it, so every key is optional.
 */
/** An objective a run's system prompt held: its id, the version of its spec, and whether it was given whole. */
export type RunObjectiveContext = { id: string; spec_version: number; whole: boolean };

export type RunMetadata = {
  prompt_source?: RunPromptSource;
  /** The objectives in the run's `<objectives>` section, in its order. */
  objective_context?: RunObjectiveContext[];
  typesafe?: RunTypesafe;
  instruction_hash?: string;
  /** What each turn of a subscription agent's run changed, in order; a turn that changed nothing has no entry. */
  turn_changes?: RunTurnChange[];
  host_id?: string;
  harness_turn?: RunHarnessTurn;
  resumed_at?: string;
  /** The generation a wake-up reopened the completed run for; the run completes again when it ends. */
  wake_reopened_generation?: number;
  /** When the run first generated with the agent-optimized browser on and the System One key not set. */
  browse_integration_off_at?: string;
  /** The Memory versions the run tracks: the one it saw and the one a refusal showed it. */
  memory?: { tracked?: boolean; seen_version?: number; conflict_version?: number };
  /** Set once the run's failure is counted in its guild's daily usage, so no later completion counts it again. */
  usage_failure_counted?: true;
};

export const agents = pgTable(
  "agents",
  {
    id: text("id").primaryKey(),
    guild_id: text("guild_id").notNull(),
    name: text("name").notNull(),
    config: jsonb("config").$type<AgentConfig>().notNull(),
    created_at: timestamptz("created_at").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
    group_chat_delivered_through: bigint("group_chat_delivered_through", {
      mode: "number",
    })
      .notNull()
      .default(0),
    focus: text("focus").notNull().default(""),
    wake_triggers: text("wake_triggers").notNull().default(""),
    avatar_shape: text("avatar_shape").notNull().default("teardrop"),
    avatar_color: text("avatar_color").notNull().default("#7c5cff"),
    org_id: text("org_id").notNull(),
    prompt: text("prompt").notNull(),
    prompt_version: integer("prompt_version").notNull().default(1),
    prompt_hash: text("prompt_hash").notNull(),
    prompt_updated_at: timestamptz("prompt_updated_at").notNull(),
    machine_id: text("machine_id").notNull(),
    deleting_at: timestamptz("deleting_at"),
  },
  (table) => [
    unique("agents_name_key").on(table.name),
    unique("agents_org_id_id_unique").on(table.org_id, table.id),
    unique("agents_id_machine_key").on(table.id, table.machine_id),
    foreignKey({
      columns: [table.org_id, table.machine_id],
      foreignColumns: [machines.org_id, machines.id],
      name: "agents_machine_fkey",
    }).onDelete("restrict"),
    index("agents_by_machine").on(table.machine_id),
    foreignKey({
      columns: [table.guild_id],
      foreignColumns: [guilds.id],
      name: "agents_guild_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.org_id],
      foreignColumns: [orgs.id],
      name: "agents_org_id_fkey",
    }),
    index("agents_by_group_delivery").on(
      table.guild_id,
      table.group_chat_delivered_through,
      table.created_at,
    ),
    index("agents_by_guild").on(table.guild_id, table.updated_at),
  ],
);

/** Where an instance stands: only a `ready` one is claimed, given a run, or reached by a route. */
export const INSTANCE_STATES = ["provisioning", "ready", "removing"] as const;
export type InstanceState = (typeof INSTANCE_STATES)[number];

/**
 * A seat an agent works from: a home and a claim on one generation at a time. The primary
 * (ordinal 1) carries the agent's id; every instance sits on its agent's machine. Its home
 * stays under the machine it was made on, `home_machine_id`, whichever machine it sits on.
 */
export const agentInstances = pgTable(
  "agent_instances",
  {
    id: text("id").$type<InstanceId>().primaryKey(),
    org_id: text("org_id").notNull(),
    agent_id: text("agent_id").notNull(),
    ordinal: smallint("ordinal").notNull(),
    machine_id: text("machine_id").notNull(),
    home_machine_id: text("home_machine_id").notNull(),
    state: text("state", { enum: INSTANCE_STATES }).notNull().default("provisioning"),
    workspace_mib: integer("workspace_mib"),
    harness_logins: jsonb("harness_logins").$type<HarnessLogins>().notNull().default(sql`'{}'::jsonb`),
    created_at: timestamptz("created_at").notNull(),
  },
  (table) => [
    unique("agent_instances_ordinal_key").on(table.agent_id, table.ordinal),
    unique("agent_instances_agent_id_key").on(table.agent_id, table.id),
    check("agent_instances_ordinal_range", sql`${table.ordinal} BETWEEN 1 AND 8`),
    check("agent_instances_primary", sql`(${table.ordinal} = 1) = (${table.id} = ${table.agent_id})`),
    check(
      "agent_instances_state_check",
      sql`${table.state} IN ('provisioning', 'ready', 'removing')`,
    ),
    foreignKey({
      columns: [table.org_id, table.agent_id],
      foreignColumns: [agents.org_id, agents.id],
      name: "agent_instances_agent_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.agent_id, table.machine_id],
      foreignColumns: [agents.id, agents.machine_id],
      name: "agent_instances_placement_fkey",
    }),
    foreignKey({
      columns: [table.org_id, table.home_machine_id],
      foreignColumns: [machines.org_id, machines.id],
      name: "agent_instances_home_machine_fkey",
    }).onDelete("restrict"),
    index("agent_instances_by_machine").on(table.machine_id),
    index("agent_instances_by_home_machine").on(table.home_machine_id),
  ],
);

/**
 * What is known of an instance's container: `starting` from before it is created until the create
 * answers, `running`, `stopping` from before it is removed until it is gone, and `unknown` when a
 * start or a stop did not go through and what holds the instance's identity is still to be read.
 */
const RUNTIME_STATES = ["starting", "running", "stopping", "unknown"] as const;

/**
 * The container of an instance that has one, from its start to its confirmed stop: a stopped
 * instance has no row. Its container's identity is the instance's id, and `creation` the label
 * that tells which start made it. `memory_kills` is how many of the processes the kernel ended in it
 * for memory were noticed, of the count its cgroup keeps from its creation. A `retired` container is
 * not used by a next start: a process in it was ended for memory, or a harness in it was not seen to
 * stop. Only a new `creation` starts out otherwise.
 */
export const instanceRuntimes = pgTable(
  "instance_runtimes",
  {
    instance_id: text("instance_id").$type<InstanceId>().primaryKey(),
    machine_id: text("machine_id").notNull(),
    state: text("state", { enum: RUNTIME_STATES }).notNull(),
    creation: text("creation").notNull(),
    memory_kills: integer("memory_kills").notNull().default(0),
    retired: boolean("retired").notNull().default(false),
  },
  (table) => [
    check("instance_runtimes_state_check", sql`${table.state} IN ('starting', 'running', 'stopping', 'unknown')`),
    foreignKey({
      columns: [table.instance_id],
      foreignColumns: [agentInstances.id],
      name: "instance_runtimes_instance_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.machine_id],
      foreignColumns: [machines.id],
      name: "instance_runtimes_machine_fkey",
    }).onDelete("restrict"),
    index("instance_runtimes_by_machine").on(table.machine_id),
  ],
);

export const runs = pgTable(
  "runs",
  {
    id: text("id").primaryKey(),
    agent_id: text("agent_id").notNull(),
    status: text("status", { enum: ["active", "completed"] }).notNull(),
    config_snapshot: jsonb("config_snapshot").$type<RunConfigSnapshot>().notNull(),
    errors: jsonb("errors").$type<RunError[]>().notNull().default(sql`'[]'::jsonb`),
    created_at: timestamptz("created_at").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
    system_prompt_hash: text("system_prompt_hash"),
    agent_prompt_hash: text("agent_prompt_hash"),
    kind: text("kind", { enum: ["direct", "group", "schedule"] }).notNull().default("direct"),
    group_chat_through_seq: bigint("group_chat_through_seq", { mode: "number" }),
    memory_prompt_hash: text("memory_prompt_hash"),
    metadata: jsonb("metadata").$type<RunMetadata>().notNull().default(sql`'{}'::jsonb`),
    org_id: text("org_id").notNull(),
    schedule_id: text("schedule_id"),
    wake_group_message_id: bigint("wake_group_message_id", { mode: "number" }),
    started_by_user_id: text("started_by_user_id"),
    instance_id: text("instance_id").$type<InstanceId>(),
    instance_ordinal: smallint("instance_ordinal").notNull(),
    scheduled_for: timestamptz("scheduled_for"),
  },
  // Typed, since runs and group_messages reference each other.
  (table): PgTableExtraConfigValue[] => [
    check("runs_kind_valid", sql`${table.kind} IN ('direct', 'group', 'schedule')`),
    check("runs_status_valid", sql`${table.status} IN ('active', 'completed')`),
    check("runs_active_has_instance", sql`${table.status} <> 'active' OR ${table.instance_id} IS NOT NULL`),
    foreignKey({
      columns: [table.agent_id, table.instance_id],
      foreignColumns: [agentInstances.agent_id, agentInstances.id],
      name: "runs_instance_fkey",
    }),
    index("runs_by_instance").on(table.instance_id).where(sql`${table.instance_id} IS NOT NULL`),
    uniqueIndex("runs_schedule_occurrence")
      .on(table.schedule_id, table.scheduled_for)
      .where(sql`${table.scheduled_for} IS NOT NULL`),
    foreignKey({
      columns: [table.agent_id],
      foreignColumns: [agents.id],
      name: "runs_agent_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.org_id],
      foreignColumns: [orgs.id],
      name: "runs_org_id_fkey",
    }),
    foreignKey({
      columns: [table.wake_group_message_id],
      foreignColumns: [groupMessages.id],
      name: "runs_wake_group_message_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.started_by_user_id],
      foreignColumns: [users.id],
      name: "runs_started_by_user_id_fkey",
    }).onDelete("set null"),
    index("runs_by_agent").on(table.agent_id, table.updated_at),
    index("runs_by_org").on(table.org_id),
    index("runs_by_agent_prompt_hash").on(table.agent_id, table.agent_prompt_hash),
    index("runs_by_schedule").on(table.schedule_id, table.created_at),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    run_id: text("run_id").notNull(),
    seq: integer("seq").notNull(),
    payload: jsonb("payload").$type<MessagePayload>().notNull(),
    metadata: jsonb("metadata").$type<MessageMetadata>().notNull().default(sql`'{}'::jsonb`),
    created_at: timestamptz("created_at").notNull(),
    cost_usd: numeric("cost_usd"),
  },
  (table) => [
    unique("messages_run_id_seq_key").on(table.run_id, table.seq),
    foreignKey({
      columns: [table.run_id],
      foreignColumns: [runs.id],
      name: "messages_run_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const groupMessages = pgTable(
  "group_messages",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    guild_id: text("guild_id").notNull(),
    seq: bigint("seq", { mode: "number" }).notNull(),
    author_type: text("author_type", { enum: ["user", "agent"] }).notNull(),
    author_name: text("author_name").notNull(),
    author_agent_id: text("author_agent_id"),
    source_run_id: text("source_run_id"),
    content: text("content").notNull(),
    created_at: timestamptz("created_at").notNull(),
    tagged_names: jsonb("tagged_names").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    tagged_agent_ids: jsonb("tagged_agent_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    tagged_user_ids: jsonb("tagged_user_ids").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    author_user_id: text("author_user_id"),
    reply_to_seq: bigint("reply_to_seq", { mode: "number" }),
    /** The operator request this message asks. */
    request_id: text("request_id"),
    /** The operator request this message answers. */
    answer_to_request_id: text("answer_to_request_id"),
    /** The objective this message mentions; the database holds its foreign key to `objectives`. */
    objective_id: text("objective_id"),
  },
  (table) => [
    unique("group_messages_guild_id_seq_key").on(table.guild_id, table.seq),
    uniqueIndex("group_messages_answer_to_request_key")
      .on(table.answer_to_request_id)
      .where(sql`${table.answer_to_request_id} IS NOT NULL`),
    index("group_messages_by_objective")
      .on(table.objective_id, table.seq)
      .where(sql`${table.objective_id} IS NOT NULL`),
    check("group_messages_author_type_check", sql`${table.author_type} IN ('user', 'agent')`),
    foreignKey({
      columns: [table.guild_id],
      foreignColumns: [guilds.id],
      name: "group_messages_guild_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.author_agent_id],
      foreignColumns: [agents.id],
      name: "group_messages_author_agent_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.source_run_id],
      foreignColumns: [runs.id],
      name: "group_messages_source_run_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.author_user_id],
      foreignColumns: [users.id],
      name: "group_messages_author_user_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.guild_id, table.reply_to_seq],
      foreignColumns: [table.guild_id, table.seq],
      name: "group_messages_reply_to_seq_fkey",
    }).onDelete("cascade"),
  ],
);

export const groupChatReads = pgTable(
  "group_chat_reads",
  {
    guild_id: text("guild_id").notNull(),
    user_id: text("user_id").notNull(),
    seen_through_seq: bigint("seen_through_seq", { mode: "number" }).notNull().default(0),
    updated_at: timestamptz("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.guild_id, table.user_id] }),
    foreignKey({
      columns: [table.guild_id],
      foreignColumns: [guilds.id],
      name: "group_chat_reads_guild_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.user_id],
      foreignColumns: [users.id],
      name: "group_chat_reads_user_id_fkey",
    }).onDelete("cascade"),
    index("group_chat_reads_by_user").on(table.user_id),
  ],
);

export const schedules = pgTable(
  "schedules",
  {
    id: text("id").primaryKey(),
    agent_id: text("agent_id").notNull(),
    instruction: text("instruction").notNull(),
    next_run_at: timestamptz("next_run_at").notNull(),
    last_run_at: timestamptz("last_run_at"),
    created_at: timestamptz("created_at").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
    cron: text("cron"),
    paused: boolean("paused").notNull().default(false),
    description: text("description").notNull().default(""),
    wake_window: jsonb("wake_window").$type<WakeWindow>(),
    window_fires: integer("window_fires").notNull().default(0),
    instance_id: text("instance_id"),
    paused_reason: text("paused_reason", { enum: ["instance_removed"] }),
    paused_instance_id: text("paused_instance_id"),
  },
  (table) => [
    check("schedules_timing_check", sql`(${table.cron} IS NULL) <> (${table.wake_window} IS NULL)`),
    check(
      "schedules_paused_reason_check",
      sql`${table.paused_reason} IS NULL OR (${table.paused_reason} = 'instance_removed' AND ${table.paused})`,
    ),
    foreignKey({
      columns: [table.agent_id, table.instance_id],
      foreignColumns: [agentInstances.agent_id, agentInstances.id],
      name: "schedules_instance_fkey",
    }),
    foreignKey({
      columns: [table.agent_id],
      foreignColumns: [agents.id],
      name: "schedules_agent_id_fkey",
    }).onDelete("cascade"),
    index("schedules_by_agent").on(table.agent_id, table.created_at),
    index("schedules_due").on(table.next_run_at),
  ],
);

export const runWakes = pgTable(
  "run_wakes",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    agent_id: text("agent_id").notNull(),
    due_at: timestamptz("due_at").notNull(),
    message: text("message"),
    state: text("state", { enum: ["pending", "fired", "cancelled"] }).notNull(),
    cancel_reason: text("cancel_reason", { enum: ["replaced", "agent", "operator", "limit", "instance_removed"] }),
    set_tool_call_id: text("set_tool_call_id").notNull(),
    created_at: timestamptz("created_at").notNull(),
    fired_at: timestamptz("fired_at"),
  },
  (table) => [
    check("run_wakes_state_check", sql`${table.state} IN ('pending', 'fired', 'cancelled')`),
    check(
      "run_wakes_cancel_reason_check",
      sql`${table.cancel_reason} IN ('replaced', 'agent', 'operator', 'limit', 'instance_removed')`,
    ),
    check(
      "run_wakes_cancelled_has_reason",
      sql`(${table.state} = 'cancelled') = (${table.cancel_reason} IS NOT NULL)`,
    ),
    check(
      "run_wakes_fired_has_time",
      sql`(${table.state} = 'fired') = (${table.fired_at} IS NOT NULL)`,
    ),
    foreignKey({
      columns: [table.run_id],
      foreignColumns: [runs.id],
      name: "run_wakes_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.agent_id],
      foreignColumns: [agents.id],
      name: "run_wakes_agent_id_fkey",
    }).onDelete("cascade"),
    uniqueIndex("run_wakes_one_pending")
      .on(table.run_id)
      .where(sql`${table.state} = 'pending'`),
    index("run_wakes_due").on(table.due_at).where(sql`${table.state} = 'pending'`),
    index("run_wakes_by_run").on(table.run_id, table.state),
  ],
);

export const videoJobs = pgTable(
  "video_jobs",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    agent_id: text("agent_id").notNull(),
    model: text("model").notNull(),
    polling_url: text("polling_url").notNull(),
    prompt: text("prompt").notNull(),
    home_path: text("home_path").notNull(),
    state: text("state", { enum: ["pending", "settled", "delivered", "dropped"] }).notNull(),
    error: text("error"),
    bytes: integer("bytes"),
    usage: jsonb("usage").$type<MediaUsageMetadata>(),
    download_attempts: integer("download_attempts").notNull().default(0),
    set_tool_call_id: text("set_tool_call_id").notNull(),
    created_at: timestamptz("created_at").notNull(),
    settled_at: timestamptz("settled_at"),
    closed_at: timestamptz("closed_at"),
  },
  (table) => [
    check("video_jobs_state_check", sql`${table.state} IN ('pending', 'settled', 'delivered', 'dropped')`),
    check("video_jobs_pending_unsettled", sql`(${table.state} = 'pending') = (${table.settled_at} IS NULL)`),
    check(
      "video_jobs_closed_has_time",
      sql`(${table.state} IN ('delivered', 'dropped')) = (${table.closed_at} IS NOT NULL)`,
    ),
    foreignKey({
      columns: [table.run_id],
      foreignColumns: [runs.id],
      name: "video_jobs_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.agent_id],
      foreignColumns: [agents.id],
      name: "video_jobs_agent_id_fkey",
    }).onDelete("cascade"),
    uniqueIndex("video_jobs_one_pending")
      .on(table.run_id)
      .where(sql`${table.state} = 'pending'`),
    index("video_jobs_open").on(table.state, table.created_at).where(sql`${table.state} IN ('pending', 'settled')`),
    index("video_jobs_by_run").on(table.run_id),
  ],
);

export const guildIssues = pgTable(
  "guild_issues",
  {
    id: text("id").primaryKey(),
    guild_id: text("guild_id").notNull(),
    org_id: text("org_id").notNull(),
    agent_id: text("agent_id"),
    agent_name: text("agent_name").notNull(),
    run_id: text("run_id"),
    kind: text("kind", { enum: ["tool_failure", "truncated", "api", "other"] }).notNull(),
    severity: text("severity", { enum: ["low", "medium", "high", "blocking"] }).notNull(),
    status: text("status", { enum: ["open", "resolved"] }).notNull().default("open"),
    summary: text("summary").notNull(),
    detail: text("detail").notNull(),
    tool_name: text("tool_name"),
    created_at: timestamptz("created_at").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
    resolved_at: timestamptz("resolved_at"),
    resolved_by: text("resolved_by"),
  },
  (table) => [
    check(
      "guild_issues_kind_check",
      sql`${table.kind} IN ('tool_failure', 'truncated', 'api', 'other')`,
    ),
    check(
      "guild_issues_severity_check",
      sql`${table.severity} IN ('low', 'medium', 'high', 'blocking')`,
    ),
    check(
      "guild_issues_status_check",
      sql`${table.status} IN ('open', 'resolved')`,
    ),
    foreignKey({
      columns: [table.guild_id],
      foreignColumns: [guilds.id],
      name: "guild_issues_guild_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.org_id],
      foreignColumns: [orgs.id],
      name: "guild_issues_org_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.agent_id],
      foreignColumns: [agents.id],
      name: "guild_issues_agent_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.run_id],
      foreignColumns: [runs.id],
      name: "guild_issues_run_id_fkey",
    }).onDelete("set null"),
    index("guild_issues_by_guild").on(table.guild_id, table.status, table.created_at),
    index("guild_issues_open_blocking")
      .on(table.agent_id)
      .where(sql`${table.status} = 'open' AND ${table.severity} = 'blocking'`),
  ],
);
