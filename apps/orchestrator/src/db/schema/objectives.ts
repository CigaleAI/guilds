/** The objectives of a guild: each with its brief, the versions of its spec, its activity, and its runs. */
import { bigint, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { agents, runs } from "./agents.js";
import { timestamptz } from "./columns.js";
import { guilds, orgs, users } from "./organisations.js";
import { operatorRequests } from "./requests.js";

/** The states of an objective: the first three are active, the last two closed. */
export const OBJECTIVE_STATES = ["open", "blocked", "in_review", "done", "cancelled"] as const;

/** The states a blocked objective returns to. */
export const OBJECTIVE_STATES_BEFORE_BLOCKED = ["open", "in_review"] as const;

/** What a blocked objective waits on: a request asked for it, an agent of its guild, or something else. */
export const OBJECTIVE_WAITING_KINDS = ["request", "agent", "other"] as const;

/** Who writes an objective: an agent with the objective tools, or a person on its page. */
export const OBJECTIVE_WRITER_TYPES = ["agent", "user"] as const;

/** Who an activity entry names: a writer, or the platform when it ends a wait on no one's behalf. */
export const OBJECTIVE_ACTOR_TYPES = [...OBJECTIVE_WRITER_TYPES, "platform"] as const;

/** The kinds of an objective's activity entries. */
export const OBJECTIVE_ACTIVITY_KINDS = ["created", "brief_changed", "spec_changed", "updated", "wait_ended", "note"] as const;

/** A place an objective's work lives: a label and an `http` or `https` URL. */
export type ObjectiveLink = { label: string; url: string };

/** One field an `updated` entry records: its name, and its value before and after; null for a value that was not set. */
export type ObjectiveFieldChange = { field: string; before: string | null; after: string | null };

/** What an activity entry records of its change, by the entry's kind. */
export type ObjectiveActivityValues =
  | { kind: "created"; title: string; summary: string }
  | { kind: "brief_changed"; action: "add" | "edit" | "remove"; entry_id: string; before: string | null; after: string | null }
  | { kind: "spec_changed"; version: number; bytes: number }
  | { kind: "updated"; changes: ObjectiveFieldChange[] }
  | { kind: "wait_ended"; request_id: string; outcome: "answered" | "withdrawn"; state: (typeof OBJECTIVE_STATES_BEFORE_BLOCKED)[number] }
  | { kind: "note" };

/**
 * One piece of work a guild tracks from the ask to the outcome. It keeps the names of its agent in
 * charge, its operator, and the agent it waits on, so it reads the same once one of them is gone.
 */
export const objectives = pgTable(
  "objectives",
  {
    id: text("id").primaryKey(),
    org_id: text("org_id").notNull(),
    guild_id: text("guild_id").notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    state: text("state", { enum: OBJECTIVE_STATES }).notNull().default("open"),
    state_before_blocked: text("state_before_blocked", { enum: OBJECTIVE_STATES_BEFORE_BLOCKED }),
    waiting_kind: text("waiting_kind", { enum: OBJECTIVE_WAITING_KINDS }),
    waiting_request_id: text("waiting_request_id"),
    waiting_agent_id: text("waiting_agent_id"),
    waiting_agent_name: text("waiting_agent_name"),
    waiting_text: text("waiting_text"),
    agent_id: text("agent_id"),
    agent_name: text("agent_name").notNull(),
    operator_user_id: text("operator_user_id"),
    operator_name: text("operator_name"),
    links: jsonb("links").$type<ObjectiveLink[]>().notNull().default(sql`'[]'::jsonb`),
    spec_text: text("spec_text").notNull().default(""),
    spec_version: integer("spec_version").notNull().default(1),
    spec_hash: text("spec_hash").notNull(),
    created_by_type: text("created_by_type", { enum: OBJECTIVE_WRITER_TYPES }).notNull(),
    created_by_id: text("created_by_id").notNull(),
    created_by_name: text("created_by_name").notNull(),
    created_at: timestamptz("created_at").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
    closed_at: timestamptz("closed_at"),
  },
  (table) => [
    check("objectives_state_check", sql`${table.state} IN ('open', 'blocked', 'in_review', 'done', 'cancelled')`),
    check("objectives_state_before_blocked_check", sql`${table.state_before_blocked} IN ('open', 'in_review')`),
    check("objectives_waiting_kind_check", sql`${table.waiting_kind} IN ('request', 'agent', 'other')`),
    check("objectives_created_by_type_check", sql`${table.created_by_type} IN ('agent', 'user')`),
    check(
      "objectives_waiting_check",
      sql`(${table.state} = 'blocked') = (${table.waiting_kind} IS NOT NULL)
        AND (${table.state} = 'blocked') = (${table.state_before_blocked} IS NOT NULL)
        AND (${table.waiting_kind} = 'request' OR ${table.waiting_request_id} IS NULL)
        AND (${table.waiting_kind} = 'agent' OR (${table.waiting_agent_id} IS NULL AND ${table.waiting_agent_name} IS NULL))
        AND (${table.waiting_kind} = 'other' OR ${table.waiting_text} IS NULL)`,
    ),
    foreignKey({ columns: [table.org_id], foreignColumns: [orgs.id], name: "objectives_org_id_fkey" }).onDelete("cascade"),
    foreignKey({ columns: [table.guild_id], foreignColumns: [guilds.id], name: "objectives_guild_id_fkey" }).onDelete("cascade"),
    foreignKey({
      columns: [table.waiting_request_id],
      foreignColumns: [operatorRequests.id],
      name: "objectives_waiting_request_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.waiting_agent_id],
      foreignColumns: [agents.id],
      name: "objectives_waiting_agent_id_fkey",
    }).onDelete("set null"),
    foreignKey({ columns: [table.agent_id], foreignColumns: [agents.id], name: "objectives_agent_id_fkey" }).onDelete("set null"),
    foreignKey({
      columns: [table.operator_user_id],
      foreignColumns: [users.id],
      name: "objectives_operator_user_id_fkey",
    }).onDelete("set null"),
    index("objectives_by_guild").on(table.guild_id, table.state, table.updated_at),
    index("objectives_by_waiting_request")
      .on(table.waiting_request_id)
      .where(sql`${table.waiting_request_id} IS NOT NULL`),
  ],
);

/** One entry of an objective's brief: what is asked for, with who wrote it and who changed it last. */
export const objectiveBriefEntries = pgTable(
  "objective_brief_entries",
  {
    id: text("id").primaryKey(),
    objective_id: text("objective_id").notNull(),
    position: integer("position").notNull(),
    text: text("text").notNull(),
    /** The seq of the group-chat message the entry cites as its source. */
    source_guild_seq: bigint("source_guild_seq", { mode: "number" }),
    created_by_type: text("created_by_type", { enum: OBJECTIVE_WRITER_TYPES }).notNull(),
    created_by_id: text("created_by_id").notNull(),
    created_by_name: text("created_by_name").notNull(),
    updated_by_type: text("updated_by_type", { enum: OBJECTIVE_WRITER_TYPES }).notNull(),
    updated_by_id: text("updated_by_id").notNull(),
    updated_by_name: text("updated_by_name").notNull(),
    created_at: timestamptz("created_at").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
  },
  (table) => [
    check("objective_brief_entries_created_by_type_check", sql`${table.created_by_type} IN ('agent', 'user')`),
    check("objective_brief_entries_updated_by_type_check", sql`${table.updated_by_type} IN ('agent', 'user')`),
    foreignKey({
      columns: [table.objective_id],
      foreignColumns: [objectives.id],
      name: "objective_brief_entries_objective_id_fkey",
    }).onDelete("cascade"),
    index("objective_brief_entries_by_objective").on(table.objective_id, table.position),
  ],
);

/** The text a write to an objective's spec replaced, by the version it was. */
export const objectiveSpecRevisions = pgTable(
  "objective_spec_revisions",
  {
    objective_id: text("objective_id").notNull(),
    version: integer("version").notNull(),
    content_text: text("content_text").notNull(),
    replaced_at: timestamptz("replaced_at").notNull(),
    replaced_by_type: text("replaced_by_type", { enum: OBJECTIVE_WRITER_TYPES }).notNull(),
    replaced_by_id: text("replaced_by_id").notNull(),
    replaced_by_name: text("replaced_by_name").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.objective_id, table.version], name: "objective_spec_revisions_pkey" }),
    check("objective_spec_revisions_replaced_by_type_check", sql`${table.replaced_by_type} IN ('agent', 'user')`),
    foreignKey({
      columns: [table.objective_id],
      foreignColumns: [objectives.id],
      name: "objective_spec_revisions_objective_id_fkey",
    }).onDelete("cascade"),
  ],
);

/**
 * One line per change to an objective, written with the change. It keeps who made it by name, and
 * outlives the run that made it.
 */
export const objectiveActivity = pgTable(
  "objective_activity",
  {
    id: text("id").primaryKey(),
    objective_id: text("objective_id").notNull(),
    org_id: text("org_id").notNull(),
    kind: text("kind", { enum: OBJECTIVE_ACTIVITY_KINDS }).notNull(),
    values: jsonb("values").$type<ObjectiveActivityValues>().notNull(),
    reason: text("reason").notNull().default(""),
    actor_type: text("actor_type", { enum: OBJECTIVE_ACTOR_TYPES }).notNull(),
    actor_id: text("actor_id"),
    actor_name: text("actor_name").notNull(),
    run_id: text("run_id"),
    tool_call_id: text("tool_call_id"),
    /** The seq of the group-chat message the writer cites as the cause. */
    source_guild_seq: bigint("source_guild_seq", { mode: "number" }),
    created_at: timestamptz("created_at").notNull(),
  },
  (table) => [
    check(
      "objective_activity_kind_check",
      sql`${table.kind} IN ('created', 'brief_changed', 'spec_changed', 'updated', 'wait_ended', 'note')`,
    ),
    check("objective_activity_actor_type_check", sql`${table.actor_type} IN ('agent', 'user', 'platform')`),
    foreignKey({
      columns: [table.objective_id],
      foreignColumns: [objectives.id],
      name: "objective_activity_objective_id_fkey",
    }).onDelete("cascade"),
    foreignKey({ columns: [table.org_id], foreignColumns: [orgs.id], name: "objective_activity_org_id_fkey" }).onDelete("cascade"),
    foreignKey({ columns: [table.run_id], foreignColumns: [runs.id], name: "objective_activity_run_id_fkey" }).onDelete("set null"),
    index("objective_activity_by_objective").on(table.objective_id, table.created_at, table.id),
  ],
);

/**
 * A run linked to an objective: it wrote to it, posted a message linked to it, or started with it
 * in its prompt.
 */
export const objectiveRuns = pgTable(
  "objective_runs",
  {
    objective_id: text("objective_id").notNull(),
    run_id: text("run_id").notNull(),
    linked_at: timestamptz("linked_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.objective_id, table.run_id], name: "objective_runs_pkey" }),
    foreignKey({
      columns: [table.objective_id],
      foreignColumns: [objectives.id],
      name: "objective_runs_objective_id_fkey",
    }).onDelete("cascade"),
    foreignKey({ columns: [table.run_id], foreignColumns: [runs.id], name: "objective_runs_run_id_fkey" }).onDelete("cascade"),
    index("objective_runs_by_run").on(table.run_id),
  ],
);
