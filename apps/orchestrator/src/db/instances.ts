/**
 * An agent's instances: the seats it works from. The agent is the definition (name, Task,
 * configuration, access, Memory); an instance is a home, a machine slot, and a claim on one
 * generation at a time. Every agent has a primary instance, ordinal 1, that carries the agent's id.
 */
import type { InferSelectModel } from "drizzle-orm";
import { newId } from "../lib/ids.js";
import { RowMissing } from "./errors.js";
import { type Queryable, stamp, withTransaction } from "./pg.js";
import { agentInstances, type AgentMoveWorker, type InstanceState } from "./schema/index.js";
import { countTerminalFailure } from "./usage.js";

import { asInstanceId, type InstanceId } from "../lib/instance-ids.js";

/** A new instance id, for an instance other than the primary. */
export function newInstanceId(): InstanceId {
  return asInstanceId(newId("inst"));
}

/** The slots of one machine, each taken by one instance; the schema's own ceiling. */
const MACHINE_SLOTS = 32;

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
    throw new RowMissing("instance insert failed: agent not found");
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

/**
 * One instance of the agent, locked against its removal for the rest of the transaction `db`
 * runs; null when the agent has none with that id.
 */
export async function lockInstanceShared(
  db: Queryable,
  agentId: string,
  instanceId: string,
): Promise<InstanceRow | null> {
  const result = await db.query<InstanceRow>(
    `SELECT ${INSTANCE_COLUMNS} FROM agent_instances WHERE agent_id = $1 AND id = $2 FOR SHARE`,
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
/** A login copy under way: the machine and the instance whose staging folder it fills. */
export type StagingCopy = { machineId: string; instanceId: InstanceId };

export async function protectedHomes(db: Queryable, stagings: readonly StagingCopy[] = []): Promise<ProtectedHome[]> {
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

/** Locks the agent's instances for a placement change, lowest ordinal first. */
export async function lockAgentInstances(db: Queryable, agentId: string): Promise<InstanceRow[]> {
  const result = await db.query<InstanceRow>(
    `SELECT ${INSTANCE_COLUMNS} FROM agent_instances WHERE agent_id = $1 ORDER BY ordinal FOR UPDATE`,
    [agentId],
  );
  return result.rows;
}

/** An instance's new slot on the machine its agent moves to. */
export type InstanceSlot = { instanceId: InstanceId; slot: number };

/**
 * Seats the agent and every instance on `machineId`, each in its slot, the instances `moving`, in
 * the transaction `db` runs: the placement key checks the agent's row and its instances' together
 * when the transaction commits, and the slot key checks no slot is taken twice.
 */
export async function moveAgentInstances(
  db: Queryable,
  agentId: string,
  machineId: string,
  slots: readonly InstanceSlot[],
): Promise<void> {
  await db.query(`UPDATE agents SET machine_id = $2 WHERE id = $1`, [agentId, machineId]);
  for (const { instanceId, slot } of slots) {
    await db.query(
      `UPDATE agent_instances SET machine_id = $3, machine_slot = $4, state = 'moving' WHERE agent_id = $1 AND id = $2`,
      [agentId, instanceId, machineId, slot],
    );
  }
}

/** A move of an agent's instances under way, as `agent_moves` records it. */
export type AgentMove = {
  agentId: string;
  fromMachineId: string;
  toMachineId: string;
  worker: AgentMoveWorker;
};

/** Records a move under way, in the transaction that moves the agent's rows. */
export async function insertAgentMove(db: Queryable, move: AgentMove, now: Date = new Date()): Promise<void> {
  await db.query(
    `INSERT INTO agent_moves (agent_id, from_machine_id, to_machine_id, worker, created_at) VALUES ($1, $2, $3, $4, $5)`,
    [move.agentId, move.fromMachineId, move.toMachineId, JSON.stringify(move.worker), stamp(now)],
  );
}

/** Every move under way, oldest first: boot resumes each once its homes have moved. */
export async function listAgentMoves(db: Queryable): Promise<AgentMove[]> {
  const result = await db.query<{ agent_id: string; from_machine_id: string; to_machine_id: string; worker: AgentMoveWorker }>(
    `SELECT agent_id, from_machine_id, to_machine_id, worker FROM agent_moves ORDER BY created_at, agent_id`,
  );
  return result.rows.map((row) => ({
    agentId: row.agent_id, fromMachineId: row.from_machine_id, toMachineId: row.to_machine_id, worker: row.worker,
  }));
}

/** Ends a move whose homes are in place: its instances `ready`, its `agent_moves` row gone. */
export async function finishAgentMove(db: Queryable, agentId: string): Promise<void> {
  await withTransaction(db, async (client) => {
    await client.query(`UPDATE agent_instances SET state = 'ready' WHERE agent_id = $1 AND state = 'moving'`, [agentId]);
    await client.query(`DELETE FROM agent_moves WHERE agent_id = $1`, [agentId]);
  });
}

/** Records the intent to delete an agent: it takes no work from here on. False when it is gone. */
export async function markAgentDeleting(db: Queryable, agentId: string, now: Date = new Date()): Promise<boolean> {
  const result = await db.query(
    `UPDATE agents SET deleting_at = COALESCE(deleting_at, $2) WHERE id = $1`,
    [agentId, stamp(now)],
  );
  return Boolean(result.rowCount);
}

/** The agents a deletion was started on and not finished: boot deletes each. */
export async function listDeletingAgents(db: Queryable): Promise<string[]> {
  const result = await db.query<{ id: string }>(
    `SELECT id FROM agents WHERE deleting_at IS NOT NULL ORDER BY deleting_at, id`,
  );
  return result.rows.map((row) => row.id);
}

/** The caps an added instance counts against: the agent's instances, and the slots of its machine. */
export type InstanceCaps = { maxInstancesPerAgent: number; maxPerMachine: number | undefined };

/** An instance to add: its agent, the ordinal it takes, and the caps it counts against. */
export type AddInstanceRequest = { agentId: string; ordinal: number; caps: InstanceCaps };

/** Why an instance was not added: its ordinal is taken, the agent is at its cap, the machine is full, or the agent is gone. */
export type AddInstanceRefusal = "ordinal_taken" | "agent_full" | "machine_full" | "agent_missing";

/**
 * Adds an instance of the agent at `ordinal`, `provisioning`, in the lowest free slot of the
 * agent's machine, in one transaction with the agent and its machine locked: the instance cap and
 * the machine's slots count instances, this one included.
 */
export async function addInstance(
  db: Queryable,
  request: AddInstanceRequest,
  now: Date = new Date(),
): Promise<{ instance: InstanceRow } | { refused: AddInstanceRefusal }> {
  const { agentId, ordinal, caps } = request;
  return withTransaction(db, async (client) => {
    const agent = await client.query<{ machine_id: string }>(
      `SELECT a.machine_id FROM agents a JOIN machines m ON m.id = a.machine_id
        WHERE a.id = $1 AND a.deleting_at IS NULL FOR UPDATE OF a, m`,
      [agentId],
    );
    const machineId = agent.rows[0]?.machine_id;
    if (machineId === undefined) {
      return { refused: "agent_missing" };
    }
    const instances = await lockAgentInstances(client, agentId);
    if (instances.some((instance) => instance.ordinal === ordinal)) {
      return { refused: "ordinal_taken" };
    }
    if (instances.length + 1 > Math.min(caps.maxInstancesPerAgent, MAX_INSTANCES_PER_AGENT)) {
      return { refused: "agent_full" };
    }
    const slots = await client.query<{ machine_slot: number }>(
      `SELECT machine_slot FROM agent_instances WHERE machine_id = $1`,
      [machineId],
    );
    const ceiling = Math.min(caps.maxPerMachine ?? MACHINE_SLOTS, MACHINE_SLOTS);
    if (slots.rows.length + 1 > ceiling) {
      return { refused: "machine_full" };
    }
    const used = new Set(slots.rows.map((row) => row.machine_slot));
    let slot = 0;
    while (used.has(slot)) {
      slot += 1;
    }
    const id = newInstanceId();
    await insertInstance(client, { id, agentId, ordinal, machineId, machineSlot: slot, state: "provisioning" }, now);
    const row = await getInstance(client, agentId, id);
    if (row === null) {
      throw new RowMissing("instance insert failed");
    }
    return { instance: row };
  });
}

/** Why an instance was not detached: it is gone, it is the primary, or one of its runs has a video job under way. */
export type DetachRefusal = "missing" | "primary" | "video_pending";

/**
 * Detaches an instance for its removal, in one transaction with its row locked: its active runs
 * complete, each that ended in failure counted in its guild's daily usage; the routines that name
 * it are paused with the reason and the instance kept as history; the pending wake-ups of its runs
 * are cancelled `instance_removed`; its runs lose their instance, keeping its ordinal; and it
 * becomes `removing`. An instance left `provisioning` has none of these and only changes state.
 * Refused while a run of it has a video job `pending` or `settled`.
 */
export async function detachInstance(
  db: Queryable,
  agentId: string,
  instanceId: string,
  now: Date = new Date(),
): Promise<DetachRefusal | null> {
  return withTransaction(db, async (client) => {
    const locked = await client.query<{ id: string; ordinal: number }>(
      `SELECT id, ordinal FROM agent_instances WHERE agent_id = $1 AND id = $2 AND state IN ('provisioning', 'ready', 'removing') FOR UPDATE`,
      [agentId, instanceId],
    );
    const instance = locked.rows[0];
    if (!instance) {
      return "missing";
    }
    if (instance.id === agentId || instance.ordinal === 1) {
      return "primary";
    }
    const videos = await client.query(
      `SELECT 1 FROM video_jobs v JOIN runs r ON r.id = v.run_id
        WHERE r.instance_id = $1 AND v.state IN ('pending', 'settled') LIMIT 1`,
      [instanceId],
    );
    if (videos.rowCount) {
      return "video_pending";
    }
    const at = stamp(now);
    const completed = await client.query<{ id: string }>(
      `UPDATE runs SET status = 'completed', updated_at = $2 WHERE instance_id = $1 AND status = 'active' RETURNING id`,
      [instanceId, at],
    );
    for (const run of completed.rows) {
      await countTerminalFailure(client, run.id, now);
    }
    await client.query(
      `UPDATE schedules SET paused = TRUE, paused_reason = 'instance_removed', paused_instance_id = instance_id, instance_id = NULL
        WHERE instance_id = $1`,
      [instanceId],
    );
    await client.query(
      `UPDATE run_wakes SET state = 'cancelled', cancel_reason = 'instance_removed'
        WHERE state = 'pending' AND run_id IN (SELECT id FROM runs WHERE instance_id = $1)`,
      [instanceId],
    );
    await client.query(`UPDATE runs SET instance_id = NULL WHERE instance_id = $1`, [instanceId]);
    await client.query(`UPDATE agent_instances SET state = 'removing' WHERE id = $1`, [instanceId]);
    return null;
  });
}

/** Deletes an instance's row once its home is gone. */
export async function deleteInstanceRow(db: Queryable, instanceId: InstanceId): Promise<void> {
  await db.query(`DELETE FROM agent_instances WHERE id = $1 AND id <> agent_id`, [instanceId]);
}

/** The instances boot finishes: added ones left `provisioning`, and removals left `removing`. */
export async function listUnsettledInstances(db: Queryable): Promise<InstanceRow[]> {
  const result = await db.query<InstanceRow>(
    `SELECT ${INSTANCE_COLUMNS} FROM agent_instances WHERE state IN ('provisioning', 'removing') AND id <> agent_id
      ORDER BY agent_id, ordinal`,
  );
  return result.rows;
}
