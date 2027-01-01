import type { InferSelectModel } from "drizzle-orm";
import type { ChangeActor } from "../lib/change-actor.js";
import { newId } from "../lib/ids.js";
import { homeAgentOnlyNotesAndFiles } from "./artifact-access.js";
import type { AgentInstance } from "./instances.js";
import type { InstanceId } from "../lib/instance-ids.js";
import { GuildNameTaken, RowMissing } from "./errors.js";
import { guildOperatorsColumn, type GuildOperatorRow } from "./guilds.js";
import { formatJsonb } from "./codecs.js";
import { machineWorkspaceMib, type MachineQueryRow } from "./machines.js";
import { withdrawAgentRequests } from "./operator-requests.js";
import { type Queryable, stamp, withTransaction } from "./pg.js";
import {
  agents,
  guilds,
  machines,
  mcpConnections,
  orgs,
  promptRevisions,
  type AgentConfig,
  type Harness,
  type HarnessLogin,
  type ToolInputSchema,
} from "./schema/index.js";

type Agent = InferSelectModel<typeof agents>;
type Machine = InferSelectModel<typeof machines>;
type Guild = InferSelectModel<typeof guilds>;

export type AgentSummaryRow = Pick<Agent, "id" | "guild_id" | "name" | "avatar_shape" | "avatar_color">;

export type GuildAgentRow = AgentSummaryRow &
  Pick<
    Agent,
    | "org_id"
    | "focus"
    | "wake_triggers"
    | "config"
    | "created_at"
    | "updated_at"
    | "prompt"
    | "prompt_version"
    | "prompt_hash"
    | "prompt_updated_at"
    | "machine_id"
  > & {
    machine_name: Machine["name"];
    machine_box: Machine["box"];
  };

/**
 * An agent as one of its instances sees it: the agent's definition, with the instance it was read
 * for (the primary unless another is named) giving the logins and disk of that home.
 */
export type AgentRow = GuildAgentRow & {
    instance_id: InstanceId;
    instance_ordinal: AgentInstance["ordinal"];
    /** The machine that stores the instance's home, which its agent may have left. */
    home_machine_id: AgentInstance["home_machine_id"];
    home_machine_name: Machine["name"];
    home_machine_max_workspace_mib: Machine["max_workspace_mib"];
    /** The disk of every home that machine stores, as last measured. */
    home_machine_workspace_mib: MachineQueryRow["workspace_mib"];
    /** The lifecycle state of the instance the row was read for. */
    instance_state: AgentInstance["state"];
    /** When a deletion of the agent started; it takes no work from then on. Null for a live agent. */
    deleting_at: Date | string | null;
    /** The measured disk of this instance's home; null until measured. */
    instance_workspace_mib: AgentInstance["workspace_mib"];
    /** The measured disk of the agent's instances, summed; null while none is measured. */
    workspace_mib: AgentInstance["workspace_mib"];
    /** The harness logins of the instance the row was read for. */
    harness_logins: AgentInstance["harness_logins"];
    machine_cpu: Machine["cpu"];
    machine_memory_mib: Machine["memory_mib"];
    machine_harnesses: Machine["harnesses"];
    guild_name: Guild["name"];
    guild_about: Guild["about"];
    guild_description: Guild["description"];
    guild_keep_tool_result_generations: Guild["keep_tool_result_generations"];
    org_slug: InferSelectModel<typeof orgs>["slug"];
    guild_operators: GuildOperatorRow[];
  };

/** Where an agent sits: its id, guild, and organisation. */
export type AgentPlaceRow = Pick<AgentRow, "id" | "guild_id" | "org_id">;

/** Where an agent sits and its config, as a change to the repositories it picks reads them. */
export type AgentRepositoriesRow = AgentPlaceRow & Pick<Agent, "config">;

/** Whose agents a connection reaches: one agent's, a guild's, an organisation's, or none for the platform's. */
export type AgentsOwner = Pick<InferSelectModel<typeof mcpConnections>, "owner_scope" | "owner_id">;

export type AgentConfigRow = Pick<
  Agent,
  "id" | "guild_id" | "name" | "config" | "created_at" | "updated_at"
>;

export type AgentConfigPatch = {
  name?: string | null | undefined;
  avatarShape?: string | null | undefined;
  avatarColor?: string | null | undefined;
  focus?: string | null | undefined;
  wakeTriggers?: string | null | undefined;
};

/** An agent's new config and the profile fields written with it; a null field keeps its value. */
export type AgentConfigUpdate = Pick<Agent, "config"> & AgentConfigPatch;

/** A login a check found in an agent's home: its harness, and whose it is when known. */
export type FoundHarnessLogin = Pick<HarnessLogin, "account"> & { harness: Harness };

/** An agent's Prompt as its file reads: `prompt.md`'s text, version, and hash. */
export type AgentPromptRow = {
  org_id: Agent["org_id"];
  agent_id: Agent["id"];
  content_text: Agent["prompt"];
  version: Agent["prompt_version"];
  content_hash: Agent["prompt_hash"];
  updated_at: Agent["prompt_updated_at"];
};

/** A Prompt's new text and its hash. */
export type PromptContent = { text: string; hash: string };

/** A script as written: the row, its organisation, its version, and whether the write created it. */
export type WrittenAgentScript = {
  script: AgentScriptRow;
  orgId: string;
  version: number;
  created: boolean;
};

export type AgentPromptRevisionRow = Pick<
  InferSelectModel<typeof promptRevisions>,
  "version" | "replaced_at" | "replaced_by_name"
> & {
  content: string;
};

export type AgentScriptRow = {
  id: string;
  agent_id: string;
  name: string;
  description: string;
  parameters: ToolInputSchema | null;
  source: string;
  source_hash: string;
  created_at: string;
  updated_at: string;
};

export type NewAgent = {
  agentId: string;
  guildId: string;
  name: string;
  config: Agent["config"];
  focus?: string | undefined;
  wakeTriggers?: string | undefined;
  avatarShape?: string | undefined;
  avatarColor?: string | undefined;
};

/**
 * Where a new agent goes: a named machine, the most agents a machine may hold, and the user who
 * places it, so that the machine holds no agent of a guild they cannot see. No `placedBy` is the
 * platform's own placement, which that rule does not hold.
 */
export type AgentPlacement = {
  placedBy?: string | undefined;
  executionTarget?: string | undefined;
  machineId?: string | null | undefined;
  maxAgentsPerMachine?: number | null | undefined;
};

export type NewAgentScript = {
  scriptId: string;
  agentId: string;
  name: string;
  description: string;
  parameters: ToolInputSchema | null;
  source: string;
  sourceHash: string;
};

type ScriptQueryRow = AgentScriptRow & {
  org_id: string;
  version: number;
};

const SCRIPT_RETURNING = `
  id, org_id, agent_id, key AS name, title AS description, content_json AS parameters,
  content_text AS source, content_hash AS source_hash, version, created_at, updated_at
`;

function scriptArtifactRow(row: ScriptQueryRow): AgentScriptRow {
  return {
    id: row.id,
    agent_id: row.agent_id,
    name: row.name,
    description: row.description,
    parameters: row.parameters ?? null,
    source: row.source,
    source_hash: row.source_hash,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function listAllAgents(pool: Queryable): Promise<AgentSummaryRow[]> {
  const result = await pool.query<AgentSummaryRow>(
    `SELECT id, guild_id, name, avatar_shape, avatar_color FROM agents ORDER BY created_at`,
  );
  return result.rows;
}

export async function listAgents(pool: Queryable, guildId: string): Promise<GuildAgentRow[]> {
  const result = await pool.query<GuildAgentRow>(
    `SELECT a.id, a.guild_id, a.org_id, a.name, a.focus, a.wake_triggers, a.avatar_shape, a.avatar_color, a.config,
            a.created_at, a.updated_at, a.prompt, a.prompt_version, a.prompt_hash, a.prompt_updated_at,
            a.machine_id, m.name AS machine_name, m.box AS machine_box
     FROM agents a JOIN machines m ON m.id = a.machine_id
     WHERE a.guild_id = $1 ORDER BY a.created_at`,
    [guildId],
  );
  return result.rows;
}

/** Whether one of the guild's operators goes by `name`, which none of its agents may take. */
export async function guildHasOperatorNamed(db: Queryable, guildId: string, name: string): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM guild_operators go JOIN users u ON u.id = go.user_id
     WHERE go.guild_id = $1 AND u.name = $2`,
    [guildId, name],
  );
  return Boolean(result.rowCount);
}

/** A new agent as written: its Prompt and the machine it sits on decided. */
export type AgentInsert = NewAgent & {
  prompt: string;
  promptHash: string;
  machineId: string;
};

/**
 * Inserts an agent into its guild's organisation with its primary instance, ready, on the
 * machine decided; returns the organisation and the Prompt's first version.
 */
export async function insertAgent(
  db: Queryable,
  agent: AgentInsert,
  now: Date,
): Promise<{ org_id: string; prompt_version: number }> {
  const result = await db.query<{ org_id: string; prompt_version: number }>(
    `WITH inserted AS (
     INSERT INTO agents (
       id, guild_id, name, config, focus, avatar_shape, avatar_color, org_id,
       created_at, updated_at, group_chat_delivered_through,
       prompt, prompt_version, prompt_hash, prompt_updated_at, wake_triggers, machine_id
     )
     SELECT $1, $2, $3, $4::jsonb, $6, $7, $8, p.org_id, $5, $5, p.group_chat_seq,
            $9, 1, $10, $5, $11, $12
     FROM guilds p WHERE p.id = $2
     RETURNING id, org_id, prompt_version, machine_id, created_at
     ), primary_instance AS (
       INSERT INTO agent_instances (id, org_id, agent_id, ordinal, machine_id, home_machine_id, state, created_at)
       SELECT id, org_id, id, 1, machine_id, machine_id, 'ready', created_at FROM inserted
     )
     SELECT org_id, prompt_version FROM inserted`,
    [
      agent.agentId,
      agent.guildId,
      agent.name,
      formatJsonb(agent.config),
      stamp(now),
      agent.focus ?? "",
      agent.avatarShape ?? "teardrop",
      agent.avatarColor ?? "#7c5cff",
      agent.prompt,
      agent.promptHash,
      agent.wakeTriggers ?? "",
      agent.machineId,
    ],
  );
  const row = result.rows[0] ?? null;
  if (!row) {
    throw new RowMissing("agent insert failed: guild not found");
  }
  return row;
}

/** Whether an agent of any organisation goes by `name`. */
export async function agentNameTaken(pool: Queryable, name: string): Promise<boolean> {
  const result = await pool.query(`SELECT 1 FROM agents WHERE name = $1 LIMIT 1`, [name]);
  return result.rows.length > 0;
}

/**
 * Deletes an agent with the access rows naming it. Every note and file stays under its home, one
 * that no row reaches any more included. An agent of a private guild first leaves the notes and
 * files with no home that only its rows reach homed in that guild (`homeAgentOnlyNotesAndFiles`).
 */
export async function deleteAgent(pool: Queryable, agentId: string): Promise<void> {
  await withTransaction(pool, async (client) => {
    await homeAgentOnlyNotesAndFiles(client, agentId);
    await client.query(`DELETE FROM artifact_access WHERE subject_type = 'agent' AND subject_id = $1`, [agentId]);
    // A secret granted only to this agent goes with it.
    await client.query(
      `DELETE FROM secrets s
        WHERE NOT s.org_wide
          AND EXISTS (SELECT 1 FROM secret_grants g WHERE g.secret_id = s.id AND g.agent_id = $1)
          AND NOT EXISTS (
                SELECT 1 FROM secret_grants g
                 WHERE g.secret_id = s.id AND (g.agent_id IS NULL OR g.agent_id <> $1))`,
      [agentId],
    );
    // A question whose asker is gone can no longer be answered to anyone.
    await withdrawAgentRequests(client, agentId, new Date());
    await client.query(`DELETE FROM agents WHERE id = $1`, [agentId]);
    await client.query(`DELETE FROM usage_counters WHERE scope = 'agent' AND scope_id = $1`, [
      agentId,
    ]);
  });
}

/**
 * The agent as `instanceId` sees it, the primary when none is named; null when the agent is missing
 * or has no instance with that id.
 */
export async function getAgent(
  pool: Queryable,
  agentId: string,
  instanceId?: InstanceId | null,
): Promise<AgentRow | null> {
  const result = await pool.query<AgentRow>(
    `SELECT
       a.id, a.guild_id, a.name, a.focus, a.wake_triggers, a.avatar_shape, a.avatar_color, a.config,
       a.created_at, a.updated_at,
       a.prompt, a.prompt_version, a.prompt_hash, a.prompt_updated_at,
       (SELECT SUM(w.workspace_mib)::bigint FROM agent_instances w WHERE w.agent_id = a.id) AS workspace_mib,
       i.harness_logins, i.id AS instance_id, i.ordinal AS instance_ordinal,
       i.state AS instance_state, i.workspace_mib AS instance_workspace_mib, a.deleting_at,
       a.machine_id, i.home_machine_id, m.name AS machine_name, m.box AS machine_box,
       m.cpu AS machine_cpu, m.memory_mib AS machine_memory_mib,
       h.name AS home_machine_name, h.max_workspace_mib AS home_machine_max_workspace_mib,
       ${machineWorkspaceMib("h")} AS home_machine_workspace_mib,
       m.harnesses AS machine_harnesses,
       p.name AS guild_name, p.about AS guild_about, p.description AS guild_description,
       p.keep_tool_result_generations AS guild_keep_tool_result_generations,
       p.org_id AS org_id, o.slug AS org_slug,
       ${guildOperatorsColumn("guild_operators")}
     FROM agents a
     JOIN guilds p ON p.id = a.guild_id
     JOIN orgs o ON o.id = p.org_id
     JOIN machines m ON m.id = a.machine_id
     JOIN agent_instances i ON i.agent_id = a.id AND i.id = COALESCE($2, a.id)
     JOIN machines h ON h.id = i.home_machine_id
     WHERE a.id = $1`,
    [agentId, instanceId ?? null],
  );
  return result.rows[0] ?? null;
}

/** Records when the instance's harness last found a login in its home, and whose it is when known. */
export async function markHarnessLogin(
  pool: Queryable,
  instanceId: InstanceId,
  login: FoundHarnessLogin,
  now: Date,
): Promise<void> {
  await pool.query(
    `UPDATE agent_instances
     SET harness_logins = harness_logins
       || jsonb_build_object($2::text, jsonb_build_object('seen_at', $3::text, 'account', $4::text))
     WHERE id = $1`,
    [instanceId, login.harness, now.toISOString(), login.account],
  );
}

/** Forgets the instance's harness login, once a check found no credential in its home. */
export async function clearHarnessLogin(
  pool: Queryable,
  instanceId: InstanceId,
  harness: Harness,
): Promise<void> {
  await pool.query(`UPDATE agent_instances SET harness_logins = harness_logins - $2::text WHERE id = $1`, [
    instanceId,
    harness,
  ]);
}

/**
 * The agents `owner` reaches whose config picks one of `names`, locked for the rest of the
 * transaction `db` runs: the agent itself, a guild's agents, or an organisation's; none for the
 * platform.
 */
export async function lockAgentsPickingRepositories(
  db: Queryable,
  owner: AgentsOwner,
  names: string[],
): Promise<AgentRepositoriesRow[]> {
  const result = await db.query<AgentRepositoriesRow>(
    `SELECT id, guild_id, org_id, config
       FROM agents
      WHERE config->'repositories' ?| $3::text[]
        AND CASE $1::text
              WHEN 'agent' THEN id = $2
              WHEN 'guild' THEN guild_id = $2
              WHEN 'org' THEN org_id = $2
              ELSE false
            END
      ORDER BY id
        FOR UPDATE`,
    [owner.owner_scope, owner.owner_id, names],
  );
  return result.rows;
}

/** The repositories an agent's config picks, and those of them it only reads. */
export type AgentRepositoryPicks = Pick<AgentConfig, "repositories" | "read_only_repositories">;

/** Replaces the repositories the agent's config picks, and those of them it only reads. */
export async function setAgentRepositories(
  db: Queryable,
  agentId: string,
  picks: AgentRepositoryPicks,
  now: Date,
): Promise<void> {
  await db.query(
    `UPDATE agents
        SET config = config || jsonb_build_object('repositories', $2::jsonb, 'read_only_repositories', $3::jsonb),
            updated_at = $4
      WHERE id = $1`,
    [agentId, formatJsonb(picks.repositories), formatJsonb(picks.read_only_repositories), stamp(now)],
  );
}


export async function getAgentPrompt(
  db: Queryable,
  orgId: string,
  agentId: string,
): Promise<AgentPromptRow | null> {
  const result = await db.query<AgentPromptRow>(
    `SELECT org_id, id AS agent_id, prompt AS content_text, prompt_version AS version,
            prompt_hash AS content_hash, prompt_updated_at AS updated_at
       FROM agents
      WHERE org_id = $1 AND id = $2`,
    [orgId, agentId],
  );
  return result.rows[0] ?? null;
}

const PROMPT_COLUMNS = `org_id, id AS agent_id, prompt AS content_text, prompt_version AS version,
  prompt_hash AS content_hash, prompt_updated_at AS updated_at`;

/** An agent's Prompt, locked for the rest of the transaction `db` runs; null when there is no such agent. */
export async function lockAgentPrompt(
  db: Queryable,
  orgId: string,
  agentId: string,
): Promise<AgentPromptRow | null> {
  const result = await db.query<AgentPromptRow>(
    `SELECT ${PROMPT_COLUMNS} FROM agents WHERE org_id = $1 AND id = $2 FOR UPDATE`,
    [orgId, agentId],
  );
  return result.rows[0] ?? null;
}

/** Keeps the text of a Prompt being replaced as a revision, stamped with who replaced it. */
export async function insertPromptRevision(
  db: Queryable,
  replaced: AgentPromptRow,
  actor: ChangeActor,
  now: Date,
): Promise<void> {
  await db.query(
    `INSERT INTO prompt_revisions (
       id, org_id, agent_id, version, content_text, replaced_at,
       replaced_by_type, replaced_by_id, replaced_by_name, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $6)`,
    [
      newId("trev"),
      replaced.org_id,
      replaced.agent_id,
      replaced.version,
      replaced.content_text,
      stamp(now),
      actor.actorType,
      actor.actorId,
      actor.actorName,
    ],
  );
}

/** Drops an agent's Prompt revisions past the newest `keep`. */
export async function prunePromptRevisions(
  db: Queryable,
  orgId: string,
  agentId: string,
  keep: number,
): Promise<void> {
  await db.query(
    `DELETE FROM prompt_revisions
      WHERE id IN (
        SELECT id FROM prompt_revisions
         WHERE org_id = $1 AND agent_id = $2
         ORDER BY version DESC
        OFFSET $3
      )`,
    [orgId, agentId, keep],
  );
}

/** Replaces the Prompt `replaced` holds with `content`, one version up; null when its version moved on. */
export async function updateAgentPrompt(
  db: Queryable,
  replaced: AgentPromptRow,
  content: PromptContent,
  now: Date,
): Promise<AgentPromptRow | null> {
  const result = await db.query<AgentPromptRow>(
    `UPDATE agents
        SET prompt = $2, prompt_hash = $3, prompt_version = prompt_version + 1, prompt_updated_at = $4
      WHERE id = $1 AND org_id = $5 AND prompt_version = $6
      RETURNING ${PROMPT_COLUMNS}`,
    [replaced.agent_id, content.text, content.hash, stamp(now), replaced.org_id, replaced.version],
  );
  return result.rows[0] ?? null;
}

export async function listAgentPromptRevisions(
  pool: Queryable,
  orgId: string,
  agentId: string,
): Promise<AgentPromptRevisionRow[]> {
  const result = await pool.query<AgentPromptRevisionRow>(
    `SELECT version, content_text AS content, replaced_at, replaced_by_name
       FROM prompt_revisions
      WHERE org_id = $1 AND agent_id = $2
      ORDER BY version DESC`,
    [orgId, agentId],
  );
  return result.rows;
}

export async function updateAgentConfig(
  pool: Queryable,
  agentId: string,
  update: AgentConfigUpdate,
  now: Date,
): Promise<AgentConfigRow | null> {
  const writeConfigPatch = async (client: Queryable): Promise<AgentConfigRow | null> => {
    if (update.name) {
      const agent =
        (
          await client.query<{ guild_id: string }>(
            `SELECT guild_id FROM agents WHERE id = $1 FOR UPDATE`,
            [agentId],
          )
        ).rows[0] ?? null;
      if (!agent) {
        return null;
      }
      const clash = await client.query(
        `SELECT 1 FROM guild_operators go JOIN users u ON u.id = go.user_id
         WHERE go.guild_id = $1 AND u.name = $2`,
        [agent.guild_id, update.name],
      );
      if (clash.rowCount) {
        throw new GuildNameTaken(update.name, "operator");
      }
    }
    const result = await client.query<AgentConfigRow>(
      `UPDATE agents
       SET config = $2::jsonb,
           updated_at = $3,
           avatar_shape = COALESCE($4, avatar_shape),
           avatar_color = COALESCE($5, avatar_color),
           focus = COALESCE($6, focus),
           wake_triggers = COALESCE($7, wake_triggers),
           name = COALESCE($8, name)
       WHERE id = $1
       RETURNING id, guild_id, name, config, created_at, updated_at`,
      [
        agentId,
        formatJsonb(update.config),
        stamp(now),
        update.avatarShape ?? null,
        update.avatarColor ?? null,
        update.focus ?? null,
        update.wakeTriggers ?? null,
        update.name ?? null,
      ],
    );
    return result.rows[0] ?? null;
  };
  return update.name ? withTransaction(pool, writeConfigPatch) : writeConfigPatch(pool);
}

/** Writes an agent's script, reviving a deleted one of the same name. */
export async function upsertAgentScript(
  pool: Queryable,
  script: NewAgentScript,
  actor: ChangeActor,
  now: Date,
): Promise<WrittenAgentScript> {
  const { scriptId, agentId, name, description, parameters, source, sourceHash } = script;
  return withTransaction(pool, async (client) => {
    const agentResult = await client.query<{
      id: string;
      org_id: string;
      guild_id: string;
      name: string;
    }>(`SELECT id, org_id, guild_id, name FROM agents WHERE id = $1`, [agentId]);
    const agent = agentResult.rows[0] ?? null;
    if (!agent) {
      throw new RowMissing("agent script upsert failed");
    }
    const payload = parameters === null ? null : formatJsonb(parameters);
    const existing = await client.query<{ id: string; deleted_at: string | null }>(
      `SELECT id, deleted_at FROM artifacts
        WHERE agent_id = $1 AND kind = 'script' AND path = 'scripts' AND key = $2
        ORDER BY created_at DESC
        LIMIT 1`,
      [agentId, name],
    );
    const previous = existing.rows[0];
    const liveId = previous?.id;
    const result = liveId
      ? await client.query<ScriptQueryRow>(
          `UPDATE artifacts
              SET title = $2, content_text = $3, content_json = $4::jsonb,
                  search_text = $5, content_hash = $6, version = version + 1,
                  deleted_at = NULL, updated_at = $7,
                  updated_by_type = $8, updated_by_id = $9, updated_by_name = $10
            WHERE id = $1
            RETURNING ${SCRIPT_RETURNING}`,
          [
            liveId,
            description,
            source,
            payload,
            description.slice(0, 400),
            sourceHash,
            stamp(now),
            actor.actorType,
            actor.actorId,
            actor.actorName,
          ],
        )
      : await client.query<ScriptQueryRow>(
          `INSERT INTO artifacts (
             id, org_id, agent_id, origin_guild_id, kind,
             collection_id, path, key, title, content_text, content_json, search_text,
             content_hash, version,
             created_by_type, created_by_id, created_by_name,
             updated_by_type, updated_by_id, updated_by_name, created_at, updated_at
           ) VALUES (
             $1,$2,$3,$4,'script',NULL,'scripts',$5,$6,$7,$8::jsonb,$9,$10,1,
             $11,$12,$13,$11,$12,$13,$14,$14
           )
           RETURNING ${SCRIPT_RETURNING}`,
          [
            scriptId,
            agent.org_id,
            agentId,
            agent.guild_id,
            name,
            description,
            source,
            payload,
            description.slice(0, 400),
            sourceHash,
            actor.actorType,
            actor.actorId,
            actor.actorName,
            stamp(now),
          ],
        );
    const row = result.rows[0] ?? null;
    if (!row) {
      throw new RowMissing("agent script upsert failed");
    }
    return {
      script: scriptArtifactRow(row),
      orgId: agent.org_id,
      version: row.version,
      created: !liveId || Boolean(previous?.deleted_at),
    };
  });
}

export async function listAgentScripts(
  pool: Queryable,
  agentId: string,
): Promise<AgentScriptRow[]> {
  const result = await pool.query<ScriptQueryRow>(
    `SELECT ${SCRIPT_RETURNING}
       FROM artifacts
      WHERE agent_id = $1 AND kind = 'script' AND path = 'scripts' AND deleted_at IS NULL
      ORDER BY key`,
    [agentId],
  );
  return result.rows.map(scriptArtifactRow);
}

export async function getAgentScript(
  pool: Queryable,
  agentId: string,
  name: string,
): Promise<AgentScriptRow | null> {
  const result = await pool.query<ScriptQueryRow>(
    `SELECT ${SCRIPT_RETURNING}
       FROM artifacts
      WHERE agent_id = $1 AND kind = 'script' AND path = 'scripts' AND key = $2
        AND deleted_at IS NULL
      LIMIT 1`,
    [agentId, name],
  );
  const row = result.rows[0] ?? null;
  return row ? scriptArtifactRow(row) : null;
}

/** Deletes an agent's script by name, stamped with the time of the delete; null when it has none such. */
export async function deleteAgentScript(
  pool: Queryable,
  actor: ChangeActor,
  agentId: string,
  name: string,
): Promise<Omit<WrittenAgentScript, "created"> | null> {
  const now = new Date();
  const result = await pool.query<ScriptQueryRow>(
    `UPDATE artifacts
        SET deleted_at = $3, updated_at = $3, updated_by_type = $4,
            updated_by_id = $5, updated_by_name = $6
      WHERE agent_id = $1 AND kind = 'script' AND path = 'scripts' AND key = $2
        AND deleted_at IS NULL
      RETURNING ${SCRIPT_RETURNING}`,
    [agentId, name, stamp(now), actor.actorType, actor.actorId, actor.actorName],
  );
  const row = result.rows[0] ?? null;
  return row ? { script: scriptArtifactRow(row), orgId: row.org_id, version: row.version } : null;
}
