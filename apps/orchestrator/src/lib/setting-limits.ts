/**
 * The largest value of each setting that the database stores or sums in a type that has one. A
 * limit is checked where its setting is written: a stored value is used as it is. A setting that
 * is not here, such as a token budget, is only compared with a count, so any positive integer does.
 */

/** The largest number a PostgreSQL `integer` holds. */
const LARGEST_INTEGER = 2_147_483_647;

export const SETTING_LIMITS = {
  /** Stored as a number of any size, and summed over the homes a machine stores, which a `bigint` holds. */
  agentMaxWorkspaceMib: LARGEST_INTEGER,
  /** `machines.max_workspace_mib`, an `integer`. */
  machineMaxWorkspaceMib: LARGEST_INTEGER,
  /** `guilds.max_agents`, an `integer`. */
  guildMaxAgents: LARGEST_INTEGER,
  /** `guilds.keep_tool_result_generations`, an `integer`; an agent's own is not. */
  guildKeepToolResultGenerations: LARGEST_INTEGER,
  /** `guilds.group_agent_message_limit`, an `integer`. */
  groupAgentMessageLimit: LARGEST_INTEGER,
} as const;
