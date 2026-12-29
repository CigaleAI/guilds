import { MachineError, machineWithAgentsFromRow, type MachineWithAgents } from "./index.js";
import { listGuildsForUser } from "../db/guilds.js";
import { getMachineWithAgents } from "../db/machines.js";
import type { Queryable } from "../db/pg.js";

/** The ids of the organisation's guilds the user can see. */
export async function visibleGuildIds(db: Queryable, orgId: string, userId: string): Promise<Set<string>> {
  return new Set((await listGuildsForUser(db, orgId, userId)).map((guild) => String(guild.id)));
}

/** Whether every agent on the machine belongs to a guild the user can see. */
export function hostsOnlyVisible(machine: MachineWithAgents, visible: ReadonlySet<string>): boolean {
  return machine.agents.every((agent) => visible.has(agent.guild_id));
}

/**
 * Refuses placing an agent on a machine that hosts an agent of a guild the user cannot see: the
 * agents on one machine share its CPU and memory, so one can slow or stop another's work (SEC-26).
 */
export async function assertCanPlaceOn(db: Queryable, orgId: string, machineId: string, userId: string): Promise<void> {
  const row = await getMachineWithAgents(db, orgId, machineId);
  if (row !== null && !hostsOnlyVisible(machineWithAgentsFromRow(row), await visibleGuildIds(db, orgId, userId))) {
    throw new MachineError(403, "the machine hosts agents of a guild you cannot see");
  }
}
