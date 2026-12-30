import { listMachineTies, type MachineTie, type MachineTieRow } from "../db/machines.js";
import type { Queryable } from "../db/pg.js";
import { visibleGuildIds } from "./access.js";
import { MachineError, type MachineRow } from "./index.js";

/** What each tie says of the agents that have it, and what ends it, in the order they are said. */
const TIES: readonly { tie: MachineTie; says: string; ends: string }[] = [
  { tie: "placed", says: "has agents on it", ends: "move or delete them first" },
  { tie: "home", says: "stores the homes of agents now on another machine", ends: "it can be deleted once they are deleted" },
  {
    tie: "container",
    says: "still runs containers of agents now on another machine",
    ends: "it can be deleted once those containers have stopped",
  },
];

/** The agents by name, those of a guild outside `visible` counted without their names. */
function agentNames(agents: readonly MachineTieRow[], visible: ReadonlySet<string>): string {
  const names = agents.filter((agent) => visible.has(agent.guild_id)).map((agent) => agent.name);
  const hidden = agents.length - names.length;
  return [...names, ...(hidden > 0 ? [`${hidden} in guilds you cannot see`] : [])].join(", ");
}

/**
 * Refuses deleting a machine an agent still depends on, naming what holds it, the agents, and what
 * ends it. An agent of a guild the user cannot see is counted, never named (SEC-25).
 */
export async function assertNothingLeftOn(db: Queryable, machine: MachineRow, userId: string): Promise<void> {
  const rows = await listMachineTies(db, machine.id);
  if (rows.length === 0) {
    return;
  }
  const visible = await visibleGuildIds(db, machine.org_id, userId);
  const reasons = TIES.flatMap(({ tie, says, ends }) => {
    const agents = rows.filter((row) => row.tie === tie);
    return agents.length > 0 ? [`${says} (${agentNames(agents, visible)}): ${ends}`] : [];
  });
  throw new MachineError(409, `machine ${machine.name} ${reasons.join("; and ")}`);
}
