/** The containers of the instances that have one: a stopped instance has no row here. */
import type { InferSelectModel } from "drizzle-orm";
import type { InstanceId } from "../lib/instance-ids.js";
import type { Queryable } from "./pg.js";
import type { agentInstances, instanceRuntimes } from "./schema/index.js";

/** An instance's container, with the agent the instance works for. */
export type RuntimeRow = InferSelectModel<typeof instanceRuntimes>
  & Pick<InferSelectModel<typeof agentInstances>, "agent_id">;

const RUNTIMES = `
  SELECT r.instance_id, r.machine_id, r.state, r.creation, i.agent_id
    FROM instance_runtimes r JOIN agent_instances i ON i.id = r.instance_id`;

/** The instance's container; null for a stopped instance. */
export async function getRuntime(db: Queryable, instanceId: InstanceId): Promise<RuntimeRow | null> {
  const result = await db.query<RuntimeRow>(`${RUNTIMES} WHERE r.instance_id = $1`, [instanceId]);
  return result.rows[0] ?? null;
}

/** Every instance's container, by instance id. */
export async function listRuntimes(db: Queryable): Promise<RuntimeRow[]> {
  return (await db.query<RuntimeRow>(`${RUNTIMES} ORDER BY r.instance_id`)).rows;
}

/** Writes what is known of an instance's container, in place of what was. */
export async function saveRuntime(db: Queryable, runtime: InferSelectModel<typeof instanceRuntimes>): Promise<void> {
  await db.query(
    `INSERT INTO instance_runtimes (instance_id, machine_id, state, creation) VALUES ($1, $2, $3, $4)
     ON CONFLICT (instance_id) DO UPDATE
       SET machine_id = EXCLUDED.machine_id, state = EXCLUDED.state, creation = EXCLUDED.creation`,
    [runtime.instance_id, runtime.machine_id, runtime.state, runtime.creation],
  );
}

/** Records that the instance's container is gone. */
export async function deleteRuntime(db: Queryable, instanceId: InstanceId): Promise<void> {
  await db.query(`DELETE FROM instance_runtimes WHERE instance_id = $1`, [instanceId]);
}

/** The ids of the agent's instances that have a container; the others are stopped. */
export async function listRunningInstances(db: Queryable, agentId: string): Promise<InstanceId[]> {
  const result = await db.query<Pick<RuntimeRow, "instance_id">>(
    "SELECT r.instance_id FROM instance_runtimes r JOIN agent_instances i ON i.id = r.instance_id WHERE i.agent_id = $1",
    [agentId],
  );
  return result.rows.map((row) => row.instance_id);
}
