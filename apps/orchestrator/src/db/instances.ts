/**
 * An agent's instances: the seats it works from. The agent is the definition (name, Task,
 * configuration, access, Memory); an instance is a home, a machine slot, and a claim on one
 * generation at a time. Every agent has a primary instance, ordinal 1, that carries the agent's id.
 */
import type { InferSelectModel } from "drizzle-orm";
import { newId } from "../lib/ids.js";
import { type Queryable, stamp } from "./pg.js";
import { agentInstances, type InstanceState } from "./schema/index.js";

declare const agentIdBrand: unique symbol;
declare const instanceIdBrand: unique symbol;

/** An agent's id: what authorisation, grants, authorship, and audit name. */
export type AgentId = string & { readonly [agentIdBrand]: true };

/** An instance's id: what names one home. The primary's equals its agent's id, as a different type. */
export type InstanceId = string & { readonly [instanceIdBrand]: true };

export function asAgentId(id: string): AgentId {
  return id as AgentId;
}

export function asInstanceId(id: string): InstanceId {
  return id as InstanceId;
}

/** The primary instance of an agent: the one that carries the agent's id as its own. */
export function primaryInstanceId(agentId: string): InstanceId {
  return agentId as InstanceId;
}

/** A new instance id, for an instance other than the primary. */
export function newInstanceId(): InstanceId {
  return newId("inst") as InstanceId;
}

/** The most instances one agent may have, whatever its policy says. */
export const MAX_INSTANCES_PER_AGENT = 8;

export type AgentInstance = InferSelectModel<typeof agentInstances>;

export type InstanceRow = Pick<
  AgentInstance,
  "agent_id" | "ordinal" | "machine_id" | "machine_slot" | "state" | "workspace_mib" | "harness_logins" | "created_at"
> & { id: InstanceId };

const INSTANCE_COLUMNS = `id, agent_id, ordinal, machine_id, machine_slot, state, workspace_mib, harness_logins, created_at`;

/** An instance to write: its agent, where it sits, and the state it starts in. */
export type InstanceInsert = {
  id: InstanceId;
  agentId: string;
  ordinal: number;
  machineId: string;
  machineSlot: number;
  state: InstanceState;
};

/**
 * Inserts an instance of an agent, in the organisation and on the machine of its agent. The
 * placement key refuses a machine other than the agent's when the transaction commits.
 */
export async function insertInstance(db: Queryable, instance: InstanceInsert, now: Date): Promise<void> {
  const result = await db.query(
    `INSERT INTO agent_instances (id, org_id, agent_id, ordinal, machine_id, machine_slot, state, created_at)
     SELECT $1, a.org_id, a.id, $3, $4, $5, $6, $7 FROM agents a WHERE a.id = $2`,
    [
      instance.id,
      instance.agentId,
      instance.ordinal,
      instance.machineId,
      instance.machineSlot,
      instance.state,
      stamp(now),
    ],
  );
  if (!result.rowCount) {
    throw new Error("instance insert failed: agent not found");
  }
}

/** The agent's instances, lowest ordinal first. */
export async function listInstances(db: Queryable, agentId: string): Promise<InstanceRow[]> {
  const result = await db.query<InstanceRow>(
    `SELECT ${INSTANCE_COLUMNS} FROM agent_instances WHERE agent_id = $1 ORDER BY ordinal`,
    [agentId],
  );
  return result.rows;
}

/** One instance of the agent; null when the agent has none with that id. */
export async function getInstance(
  db: Queryable,
  agentId: string,
  instanceId: string,
): Promise<InstanceRow | null> {
  const result = await db.query<InstanceRow>(
    `SELECT ${INSTANCE_COLUMNS} FROM agent_instances WHERE agent_id = $1 AND id = $2`,
    [agentId, instanceId],
  );
  return result.rows[0] ?? null;
}

/** Sets an instance's lifecycle state. */
export async function setInstanceState(
  db: Queryable,
  instanceId: InstanceId,
  state: InstanceState,
): Promise<void> {
  await db.query(`UPDATE agent_instances SET state = $2 WHERE id = $1`, [instanceId, state]);
}

/** Records the measured size of an instance's home, in MiB. */
export async function setInstanceWorkspaceMib(
  db: Queryable,
  instanceId: InstanceId,
  mib: number,
): Promise<void> {
  await db.query(`UPDATE agent_instances SET workspace_mib = $2 WHERE id = $1`, [instanceId, mib]);
}

/** A folder that has an owner: the home of an instance on one machine, or a login copy's staging. */
export type ProtectedHome = {
  machineId: string;
  /** The folder's name under the machine's homes: an instance id, or a staging folder's name. */
  folder: string;
  reason: "instance" | "moving" | "staging";
};

/** The staging folder of a login copy into `instanceId`, beside the destination's home. */
export function stagingFolder(instanceId: InstanceId): string {
  return `.staging-${instanceId}`;
}

/**
 * Every folder under a machine's homes that has an owner: each instance's home on its machine, in
 * any state; each instance of a move under way, under both machines; and the staging folder of a
 * login copy under way. The workspace sweeper and the boot layout read this and nothing else.
 */
export async function protectedHomes(
  db: Queryable,
  stagings: ReadonlyArray<{ machineId: string; instanceId: InstanceId }> = [],
): Promise<ProtectedHome[]> {
  const result = await db.query<{ machine_id: string; folder: string; reason: "instance" | "moving" }>(
    `SELECT i.machine_id, i.id AS folder, 'instance' AS reason FROM agent_instances i
     UNION ALL
     SELECT m.from_machine_id, i.id, 'moving' FROM agent_moves m JOIN agent_instances i ON i.agent_id = m.agent_id
     UNION ALL
     SELECT m.to_machine_id, i.id, 'moving' FROM agent_moves m JOIN agent_instances i ON i.agent_id = m.agent_id
     ORDER BY 1, 2`,
  );
  return [
    ...result.rows.map((row) => ({ machineId: row.machine_id, folder: row.folder, reason: row.reason })),
    ...stagings.map((staging) => ({
      machineId: staging.machineId,
      folder: stagingFolder(staging.instanceId),
      reason: "staging" as const,
    })),
  ];
}
