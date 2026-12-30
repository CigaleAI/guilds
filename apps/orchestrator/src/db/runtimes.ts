/** The containers of the instances that have one: a stopped instance has no row here. */
import type { InferSelectModel } from "drizzle-orm";
import type { InstanceId } from "../lib/instance-ids.js";
import type { Queryable } from "./pg.js";
import type { agentInstances, instanceRuntimes, machines } from "./schema/index.js";

/** An instance's container, with the agent the instance works for. */
export type RuntimeRow = InferSelectModel<typeof instanceRuntimes>
  & Pick<InferSelectModel<typeof agentInstances>, "agent_id">;

const RUNTIMES = `
  SELECT r.instance_id, r.machine_id, r.state, r.creation, r.memory_kills, r.retired, i.agent_id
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

/** An instance's container as a start or a stop records it. */
export type RecordedRuntime = Omit<InferSelectModel<typeof instanceRuntimes>, "memory_kills" | "retired">;

/**
 * Writes what is known of an instance's container, in place of what was. The processes noticed
 * ended for memory stay counted for the same creation, which stays retired when it was; a new one
 * has none, and is not.
 */
export async function saveRuntime(db: Queryable, runtime: RecordedRuntime): Promise<void> {
  await db.query(
    `INSERT INTO instance_runtimes (instance_id, machine_id, state, creation) VALUES ($1, $2, $3, $4)
     ON CONFLICT (instance_id) DO UPDATE
       SET machine_id = EXCLUDED.machine_id, state = EXCLUDED.state, creation = EXCLUDED.creation,
           memory_kills = CASE WHEN instance_runtimes.creation = EXCLUDED.creation
                               THEN instance_runtimes.memory_kills ELSE 0 END,
           retired = instance_runtimes.retired AND instance_runtimes.creation = EXCLUDED.creation`,
    [runtime.instance_id, runtime.machine_id, runtime.state, runtime.creation],
  );
}

/**
 * Records that `kills` processes were ended for memory in a running container so far, and retires
 * it. Returns the
 * name of the machine whose pool it is in; null when as many were recorded already, or when the
 * instance's row no longer says that container runs.
 */
export async function recordMemoryKills(
  db: Queryable,
  container: Pick<RuntimeRow, "instance_id" | "creation">,
  kills: number,
): Promise<InferSelectModel<typeof machines>["name"] | null> {
  const result = await db.query<Pick<InferSelectModel<typeof machines>, "name">>(
    `UPDATE instance_runtimes r SET memory_kills = $3, retired = TRUE FROM machines m
      WHERE r.instance_id = $1 AND r.creation = $2 AND r.state = 'running'
        AND r.memory_kills < $3 AND m.id = r.machine_id
      RETURNING m.name`,
    [container.instance_id, container.creation, kills],
  );
  return result.rows[0]?.name ?? null;
}

/** Records that the instance's container is not used again; nothing for a stopped instance, which has none. */
export async function retireRuntime(db: Queryable, instanceId: InstanceId): Promise<void> {
  await db.query("UPDATE instance_runtimes SET retired = TRUE WHERE instance_id = $1", [instanceId]);
}

/** Records that the instance's container is gone. */
export async function deleteRuntime(db: Queryable, instanceId: InstanceId): Promise<void> {
  await db.query(`DELETE FROM instance_runtimes WHERE instance_id = $1`, [instanceId]);
}

/** What is known of the containers of the agent's instances; one it does not list is stopped. */
export async function listRuntimeStates(
  db: Queryable,
  agentId: string,
): Promise<Pick<RuntimeRow, "instance_id" | "state">[]> {
  const result = await db.query<Pick<RuntimeRow, "instance_id" | "state">>(
    "SELECT r.instance_id, r.state FROM instance_runtimes r JOIN agent_instances i ON i.id = r.instance_id WHERE i.agent_id = $1",
    [agentId],
  );
  return result.rows;
}
