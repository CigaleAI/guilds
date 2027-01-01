/** The questions agents ask operators in a guild's group chat. */
import { bigint, check, foreignKey, index, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { agents, runs } from "./agents.js";
import { timestamptz } from "./columns.js";
import { guilds, orgs, users } from "./organisations.js";

/**
 * A question an agent asks one operator of its guild in the group chat. It keeps the question's
 * text and the names of the agent and the operator, so it reads the same once the message, the
 * run, the agent or the user is gone.
 */
export const operatorRequests = pgTable(
  "operator_requests",
  {
    id: text("id").primaryKey(),
    org_id: text("org_id").notNull(),
    guild_id: text("guild_id").notNull(),
    agent_id: text("agent_id"),
    agent_name: text("agent_name").notNull(),
    recipient_user_id: text("recipient_user_id"),
    recipient_name: text("recipient_name").notNull(),
    question: text("question").notNull(),
    question_message_id: bigint("question_message_id", { mode: "number" }).notNull(),
    question_seq: bigint("question_seq", { mode: "number" }).notNull(),
    source_run_id: text("source_run_id"),
    tool_call_id: text("tool_call_id"),
    state: text("state", { enum: ["open", "answered", "withdrawn"] }).notNull().default("open"),
    answer: text("answer"),
    answer_seq: bigint("answer_seq", { mode: "number" }),
    closed_by_user_id: text("closed_by_user_id"),
    closed_by_name: text("closed_by_name"),
    created_at: timestamptz("created_at").notNull(),
    updated_at: timestamptz("updated_at").notNull(),
    closed_at: timestamptz("closed_at"),
    /** The objective of the request's question; the database holds its foreign key to `objectives`. */
    objective_id: text("objective_id"),
  },
  (table) => [
    check("operator_requests_state_check", sql`${table.state} IN ('open', 'answered', 'withdrawn')`),
    foreignKey({
      columns: [table.org_id],
      foreignColumns: [orgs.id],
      name: "operator_requests_org_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.guild_id],
      foreignColumns: [guilds.id],
      name: "operator_requests_guild_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.agent_id],
      foreignColumns: [agents.id],
      name: "operator_requests_agent_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.recipient_user_id],
      foreignColumns: [users.id],
      name: "operator_requests_recipient_user_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.source_run_id],
      foreignColumns: [runs.id],
      name: "operator_requests_source_run_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.closed_by_user_id],
      foreignColumns: [users.id],
      name: "operator_requests_closed_by_user_id_fkey",
    }).onDelete("set null"),
    index("operator_requests_by_guild").on(table.guild_id, table.state, table.created_at),
    index("operator_requests_open_by_recipient")
      .on(table.recipient_user_id)
      .where(sql`${table.state} = 'open'`),
    uniqueIndex("operator_requests_tool_call_key")
      .on(table.source_run_id, table.tool_call_id)
      .where(sql`${table.source_run_id} IS NOT NULL AND ${table.tool_call_id} IS NOT NULL`),
  ],
);
