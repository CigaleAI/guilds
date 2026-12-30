import type { InferSelectModel } from "drizzle-orm";
import { newId } from "../lib/ids.js";
import type { InstanceId } from "../lib/instance-ids.js";
import { SETTING_LIMITS } from "../lib/setting-limits.js";
import { pickColumns } from "./columns.js";
import { RowMissing } from "./errors.js";
import { type Queryable, stamp } from "./pg.js";
import {
  DEFAULT_MACHINE_BOX,
  DEFAULT_MACHINE_MAX_WORKSPACE_MIB,
  DEFAULT_MACHINE_NAME,
  type AgentConfig,
  type agentInstances,
  agents,
  machines,
} from "./schema/index.js";

type Machine = InferSelectModel<typeof machines>;

const MACHINE_KEYS = [
  "id",
  "org_id",
  "name",
  "box",
  "cpu",
  "memory_mib",
  "max_workspace_mib",
  "harnesses",
] as const;

/**
 * A machine as stored: its numeric `cpu` is the text the driver reads it as. `workspace_mib` is
 * the disk of the homes it stores, summed as last measured; null until one was.
 */
export type MachineQueryRow = Pick<Machine, (typeof MACHINE_KEYS)[number]> & { workspace_mib: number | null };

/** What ties an agent to a machine: it is placed there, or, placed elsewhere, has a home or a container left there. */
export type MachineTie = "placed" | "home" | "container";

/** An agent tied to a machine, as the machine listing reads it from the agent and its config. */
export type MachineAgentQueryRow = HostedAgentConfig & {
  id: string;
  name: string;
  guild_id: string;
  guild_name: string;
  tie: MachineTie;
  /** How many instances the agent has placed on the machine, its primary included: none unless its tie is `placed`. */
  instances: number;
};

/** A machine with the agents tied to it, and the disk the homes it stores reserve: each its agent's disk cap. */
export type MachineWithAgentsQueryRow = MachineQueryRow & {
  allocated_workspace_mib: number;
  agents: MachineAgentQueryRow[] | null;
};

/** What a machine is written with: its name, its tier, a custom tier's size, and its disk cap. */
export type MachineSpec = Pick<Machine, "name" | "box" | "memory_mib" | "max_workspace_mib"> & {
  cpu: number | null;
};

/** A machine, by its organisation and its id. */
export type MachineKey = Pick<Machine, "org_id" | "id">;

/** The settings of an agent on a machine that say what it needs of the machine. */
export type HostedAgentConfig = Pick<AgentConfig, "browser" | "model" | "harness">;

const AGENT_PLACEMENT_KEYS = ["org_id", "guild_id", "config", "machine_id"] as const;

/** Where an agent sits, with its organisation and config, locked for the rest of the transaction. */
export type AgentPlacementRow = Pick<
  InferSelectModel<typeof agents>,
  (typeof AGENT_PLACEMENT_KEYS)[number]
>;

/** The disk of the homes the machine `machine` names stores, wherever their agents are, as last measured. */
export function machineWorkspaceMib(machine: "h" | "m" | "machines"): string {
  return `(SELECT SUM(used.workspace_mib)::bigint FROM agent_instances used WHERE used.home_machine_id = ${machine}.id)`;
}

const MACHINE_COLUMNS = `${pickColumns(machines, MACHINE_KEYS)}, ${machineWorkspaceMib("machines")} AS workspace_mib`;

/** The agents tied to the machine `machine` names, each once as `agent_id`, with the first of its ties as `tie`. */
function machineTies(machine: "m.id" | "$1"): string {
  return `(SELECT held.agent_id, (ARRAY['placed', 'home', 'container'])[MIN(held.rank)] AS tie
             FROM (SELECT id AS agent_id, 1 AS rank FROM agents WHERE machine_id = ${machine}
                   UNION ALL
                   SELECT agent_id, 2 FROM agent_instances WHERE home_machine_id = ${machine}
                   UNION ALL
                   SELECT i.agent_id, 3 FROM instance_runtimes r JOIN agent_instances i ON i.id = r.instance_id
                    WHERE r.machine_id = ${machine}) held
            GROUP BY held.agent_id)`;
}

/**
 * The machines with the agents tied to each. A home counts in `allocated_workspace_mib` for its
 * agent's cap, and for the largest one a write takes when the stored cap is larger.
 */
const MACHINES_WITH_AGENTS = `
  SELECT ${pickColumns(machines, MACHINE_KEYS, "m")}, ${machineWorkspaceMib("m")} AS workspace_mib,
         (SELECT COALESCE(SUM(LEAST((a.config->>'max_workspace_mib')::numeric, ${SETTING_LIMITS.agentMaxWorkspaceMib})), 0)::bigint
            FROM agent_instances i JOIN agents a ON a.id = i.agent_id
           WHERE i.home_machine_id = m.id) AS allocated_workspace_mib,
         (SELECT COALESCE(
                   jsonb_agg(jsonb_build_object(
                               'id', a.id, 'name', a.name, 'guild_id', a.guild_id, 'guild_name', g.name,
                               'tie', t.tie,
                               'instances', (SELECT COUNT(*) FROM agent_instances i WHERE i.agent_id = a.id AND i.machine_id = m.id),
                               'browser', COALESCE((a.config->>'browser')::boolean, FALSE),
                               'model', a.config->'model', 'harness', a.config->'harness')
                             ORDER BY a.created_at, a.id),
                   '[]'::jsonb)
            FROM ${machineTies("m.id")} t JOIN agents a ON a.id = t.agent_id JOIN guilds g ON g.id = a.guild_id) AS agents
    FROM machines m`;

/** The default initial machine, created in the transaction that creates it. */
export async function insertDefaultMachine(
  client: Queryable,
  orgId: string,
  now: Date,
): Promise<string> {
  const machineId = newId("mach");
  await client.query(
    `INSERT INTO machines (id, org_id, name, box, max_workspace_mib, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $6)`,
    [
      machineId,
      orgId,
      DEFAULT_MACHINE_NAME,
      DEFAULT_MACHINE_BOX,
      DEFAULT_MACHINE_MAX_WORKSPACE_MIB,
      stamp(now),
    ],
  );
  return machineId;
}

/** The organisation's machines, oldest first, locked for the rest of the transaction `db` runs. */
export async function lockOrgMachines(db: Queryable, orgId: string): Promise<MachineQueryRow[]> {
  const result = await db.query<MachineQueryRow>(
    `SELECT ${MACHINE_COLUMNS} FROM machines WHERE org_id = $1 ORDER BY created_at, name FOR UPDATE`,
    [orgId],
  );
  return result.rows;
}

/** One machine of the organisation, locked for the rest of the transaction; null when it has none such. */
export async function lockMachine(
  db: Queryable,
  orgId: string,
  machineId: string,
): Promise<MachineQueryRow | null> {
  const result = await db.query<MachineQueryRow>(
    `SELECT ${MACHINE_COLUMNS} FROM machines WHERE org_id = $1 AND id = $2 FOR UPDATE`,
    [orgId, machineId],
  );
  return result.rows[0] ?? null;
}

/** The settings of each agent placed on a machine that say what it needs of the machine. */
export async function listHostedAgentConfigs(db: Queryable, machineId: string): Promise<HostedAgentConfig[]> {
  const result = await db.query<HostedAgentConfig>(
    `SELECT COALESCE((config->>'browser')::boolean, FALSE) AS browser,
            config->'model' AS model, config->'harness' AS harness
       FROM agents WHERE machine_id = $1`,
    [machineId],
  );
  return result.rows;
}

/** The organisation's machines, oldest first, each with the agents tied to it. */
export async function listMachines(
  pool: Queryable,
  orgId: string,
): Promise<MachineWithAgentsQueryRow[]> {
  const result = await pool.query<MachineWithAgentsQueryRow>(
    `${MACHINES_WITH_AGENTS} WHERE m.org_id = $1 ORDER BY m.created_at, m.name`,
    [orgId],
  );
  return result.rows;
}

/** One machine of the organisation with the agents tied to it. */
export async function getMachineWithAgents(
  pool: Queryable,
  orgId: string,
  machineId: string,
): Promise<MachineWithAgentsQueryRow | null> {
  const result = await pool.query<MachineWithAgentsQueryRow>(
    `${MACHINES_WITH_AGENTS} WHERE m.org_id = $1 AND m.id = $2`,
    [orgId, machineId],
  );
  return result.rows[0] ?? null;
}

export async function getMachine(
  pool: Queryable,
  orgId: string,
  machineId: string,
): Promise<MachineQueryRow | null> {
  const result = await pool.query<MachineQueryRow>(
    `SELECT ${MACHINE_COLUMNS} FROM machines WHERE org_id = $1 AND id = $2`,
    [orgId, machineId],
  );
  return result.rows[0] ?? null;
}

/** The instances placed on a machine, every agent's: what `maxAgentsPerMachine` counts. */
export async function countMachineInstances(pool: Queryable, machineId: string): Promise<number> {
  const result = await pool.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM agent_instances WHERE machine_id = $1`,
    [machineId],
  );
  return result.rows[0]?.count ?? 0;
}

/** An instance placed on a machine or running in its pool; `in_pool` when its recorded container is in the pool. */
export type MachineInstanceRow = Pick<InferSelectModel<typeof agentInstances>, "agent_id"> & {
  id: InstanceId;
  in_pool: boolean;
};

/**
 * The instances placed on a machine, those whose recorded container is in its pool, and those
 * `listedIds` names: the ones a provider lists a container of there.
 */
export async function listMachineInstances(
  db: Queryable,
  machineId: string,
  listedIds: readonly string[],
): Promise<MachineInstanceRow[]> {
  const result = await db.query<MachineInstanceRow>(
    `SELECT i.id, i.agent_id, r.instance_id IS NOT NULL AS in_pool
       FROM agent_instances i
       LEFT JOIN instance_runtimes r ON r.instance_id = i.id AND r.machine_id = $1
      WHERE i.machine_id = $1 OR r.instance_id IS NOT NULL OR i.id = ANY($2::text[])
      ORDER BY i.agent_id, i.ordinal`,
    [machineId, listedIds],
  );
  return result.rows;
}

export async function countOrgMachines(db: Queryable, orgId: string): Promise<number> {
  const result = await db.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM machines WHERE org_id = $1`,
    [orgId],
  );
  return result.rows[0]?.count ?? 0;
}

export type MachineTieRow = { name: string; guild_id: string; tie: MachineTie };

/** The agents that depend on a machine, by name, each once under the first of its ties. */
export async function listMachineTies(db: Queryable, machineId: string): Promise<MachineTieRow[]> {
  const result = await db.query<MachineTieRow>(
    `SELECT a.name, a.guild_id, t.tie
       FROM ${machineTies("$1")} t JOIN agents a ON a.id = t.agent_id
      ORDER BY a.name, a.id`,
    [machineId],
  );
  return result.rows;
}

/** Whether the organisation has a machine other than `machineId`. */
export async function orgHasOtherMachines(
  db: Queryable,
  orgId: string,
  machineId: string,
): Promise<boolean> {
  const result = await db.query(`SELECT 1 FROM machines WHERE org_id = $1 AND id <> $2 LIMIT 1`, [
    orgId,
    machineId,
  ]);
  return Boolean(result.rowCount);
}

export async function insertMachine(
  db: Queryable,
  orgId: string,
  machine: MachineSpec,
  now: Date,
): Promise<MachineQueryRow> {
  const result = await db.query<MachineQueryRow>(
    `INSERT INTO machines (id, org_id, name, box, cpu, memory_mib, max_workspace_mib, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
     RETURNING ${MACHINE_COLUMNS}`,
    [
      newId("mach"),
      orgId,
      machine.name,
      machine.box,
      machine.cpu,
      machine.memory_mib,
      machine.max_workspace_mib,
      stamp(now),
    ],
  );
  const row = result.rows[0] ?? null;
  if (!row) {
    throw new RowMissing("machine insert failed");
  }
  return row;
}

/** Writes a machine's name, tier, size, and disk cap. */
export async function updateMachine(
  db: Queryable,
  key: MachineKey,
  machine: MachineSpec,
  now: Date,
): Promise<MachineQueryRow> {
  const result = await db.query<MachineQueryRow>(
    `UPDATE machines
        SET name = $3, box = $4, cpu = $5, memory_mib = $6, max_workspace_mib = $7, updated_at = $8
      WHERE org_id = $1 AND id = $2
      RETURNING ${MACHINE_COLUMNS}`,
    [
      key.org_id,
      key.id,
      machine.name,
      machine.box,
      machine.cpu,
      machine.memory_mib,
      machine.max_workspace_mib,
      stamp(now),
    ],
  );
  const row = result.rows[0] ?? null;
  if (!row) {
    throw new RowMissing("machine update failed");
  }
  return row;
}

export async function deleteMachine(db: Queryable, machineId: string): Promise<void> {
  await db.query(`DELETE FROM machines WHERE id = $1`, [machineId]);
}

/** Where an agent sits, locked for the rest of the transaction `db` runs; null when there is no such agent. */
export async function lockAgentPlacement(
  db: Queryable,
  agentId: string,
): Promise<AgentPlacementRow | null> {
  const result = await db.query<AgentPlacementRow>(
    `SELECT ${pickColumns(agents, AGENT_PLACEMENT_KEYS, "a")} FROM agents a WHERE a.id = $1 FOR UPDATE`,
    [agentId],
  );
  return result.rows[0] ?? null;
}

/** The coding harness CLIs the runtime image carries, as its container reported them. */
export async function setMachineHarnesses(
  pool: Queryable,
  machineId: string,
  harnesses: string[],
): Promise<void> {
  await pool.query(`UPDATE machines SET harnesses = $2 WHERE id = $1`, [machineId, harnesses]);
}

export async function listMachineIds(pool: Queryable): Promise<string[]> {
  const result = await pool.query<{ id: string }>(`SELECT id FROM machines ORDER BY id`);
  return result.rows.map((row) => row.id);
}

