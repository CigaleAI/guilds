import { enqueueCleanup } from "../db/machine-cleanup.js";
import { processCleanup } from "./cleanup.js";
import { resolveTarget } from "../policy/targets.js";
import {
  countOrgMachines,
  deleteMachine,
  getMachine,
  getMachineWithAgents,
  insertMachine,
  listHostedAgentConfigs,
  listMachineInstances,
  listMachines,
  lockMachine,
  orgHasOtherMachines,
  updateMachine,
  type MachineKey,
} from "../db/machines.js";
import { lockOrg, type OrgMembershipRow } from "../db/orgs.js";
import { isUniqueViolation, type Queryable, tryInTransaction, withTransaction } from "../db/pg.js";
import { modelSourceOf, type ModelSource } from "../db/schema/index.js";
import type { AgentMachines } from "../generation/machines.js";
import { canManageSettings } from "../organisations/index.js";
import { executionLimits, machineCap, type OrgPolicy } from "../policy/index.js";
import { visibleGuildIds } from "./access.js";
import { assertNothingLeftOn } from "./deletion.js";
import {
  agentNeedsOf,
  agentsMinimum,
  isMadeSmaller,
  MachineChangedError,
  MachineError,
  machineFromRow,
  machineSize,
  machineSizeChanged,
  machineWithAgentsFromRow,
  agentsByInstance,
  plannedLoad,
  sizeLabel,
  sizeMeets,
  validateMachineInput,
  type MachineBody,
  type MachineInput,
  type MachineAgent,
  type MachineRow,
  type MachineSize,
  type MachineWithAgents,
} from "./index.js";

/** What an organisation's machines are managed through, built once from the app's services. */
export type MachineServices = {
  db: Queryable;
  policy: OrgPolicy;
  /** The containers the machines run in; absent on a box without a generation loop. */
  containers: Pick<AgentMachines, "machineChanged" | "withEmptyPool" | "deleteMachine" | "cleanupTarget"> | null;
};

/** A member of the organisation acting on its machines: their membership, and who they are. */
export type MachineMember = { membership: OrgMembershipRow; userId: string };

/** An agent tied to a machine as the viewer sees it: who it is, its guild, its tie, its model source, and what it runs there. */
export type MachineItemAgent = Pick<MachineAgent, "id" | "name" | "guild_id" | "guild_name" | "tie" | "browser" | "instances"> & {
  model_source: ModelSource["kind"];
};

/**
 * A machine as the operator app shows it: its size, the agents tied to it, the planned load of
 * those placed on it (the sum of their minimums), and its disk with what the homes it stores use and reserve of it, each its
 * agent's disk cap. Agents of guilds the viewer cannot see count toward the planned load, the disk,
 * and `hidden_agents`, with no name or guild.
 */
export type MachineItem = Pick<MachineRow, "id" | "name" | "box" | "max_workspace_mib" | "workspace_mib" | "harnesses"> &
  MachineSize & {
    allocated_workspace_mib: number;
    planned_cpu: number;
    planned_mib: number;
    agents: MachineItemAgent[];
    hidden_agents: number;
    /** How many instances the hidden agents have placed on it. */
    hidden_instances: number;
  };

/** The machine as the operator app shows it to a viewer who sees the guilds `visibleGuildIds` names. */
export function machineItem(
  machine: MachineWithAgents,
  visibleGuildIds: ReadonlySet<string>,
): MachineItem {
  const size = machineSize(machine);
  const visible = machine.agents.filter((agent) => visibleGuildIds.has(agent.guild_id));
  const planned = plannedLoad(agentsByInstance(machine.agents).map(agentNeedsOf));
  return {
    id: machine.id,
    name: machine.name,
    box: machine.box,
    cpu: size.cpu,
    memory_mib: size.memory_mib,
    max_workspace_mib: machine.max_workspace_mib,
    workspace_mib: machine.workspace_mib,
    allocated_workspace_mib: machine.allocated_workspace_mib,
    harnesses: machine.harnesses,
    planned_cpu: planned.cpu,
    planned_mib: planned.memory_mib,
    agents: visible.map((agent) => ({
      id: agent.id,
      name: agent.name,
      guild_id: agent.guild_id,
      guild_name: agent.guild_name,
      tie: agent.tie,
      browser: agent.browser,
      instances: agent.instances,
      model_source: modelSourceOf(agent).kind,
    })),
    hidden_agents: machine.agents.length - visible.length,
    hidden_instances: agentsByInstance(machine.agents.filter((agent) => !visibleGuildIds.has(agent.guild_id))).length,
  };
}

/** Refuses a member who is not an owner or admin: only they manage machines. */
function assertManagesMachines(member: MachineMember): void {
  if (!canManageSettings(member.membership.role)) {
    throw new MachineError(403, "only owners and admins manage machines");
  }
}

async function viewMachine(
  db: Queryable,
  member: MachineMember,
  machineId: string,
): Promise<MachineItem> {
  const orgId = member.membership.id;
  const row = await getMachineWithAgents(db, orgId, machineId);
  if (row === null) {
    throw new MachineError(404, "machine not found");
  }
  return machineItem(machineWithAgentsFromRow(row), await visibleGuildIds(db, orgId, member.userId));
}

/** The organisation's machines, with the agents on each the member may see. */
export async function listOrgMachines(
  db: Queryable,
  member: MachineMember,
): Promise<MachineItem[]> {
  const orgId = member.membership.id;
  const visible = await visibleGuildIds(db, orgId, member.userId);
  return (await listMachines(db, orgId)).map((row) => machineItem(machineWithAgentsFromRow(row), visible));
}

/** The refusal of a name the organisation already gives another machine. */
function nameConflict(machine: MachineInput): MachineError {
  return new MachineError(409, `${machine.name} is already a machine of this organisation`);
}

/**
 * Adds a machine to the organisation. With a `cap`, the machines are counted under the
 * organisation's lock and a full organisation is refused with the cap's error.
 */
async function addMachine(
  services: MachineServices,
  orgId: string,
  machine: MachineInput,
  requested: string | undefined,
): Promise<MachineRow> {
  const { db, policy } = services;
  const cap = await machineCap(policy, orgId);
  try {
    return await withTransaction(db, async (client) => {
      await lockOrg(client, orgId);
      if (cap !== null && (await countOrgMachines(client, orgId)) >= cap.max) {
        throw cap.refuse();
      }
      const target = await resolveTarget(client, policy.targets, { orgId, requested }, "write");
      const row = await insertMachine(client, orgId, machine, new Date());
      if (target) await policy.targets?.bind(client, target, { kind: "machine", id: row.id });
      return machineFromRow(row);
    });
  } catch (error) {
    throw isUniqueViolation(error) ? nameConflict(machine) : error;
  }
}

/** Refuses a size below the minimum of an agent on the machine. */
async function assertMeetsAgents(db: Queryable, machineId: string, machine: MachineInput): Promise<void> {
  const hosted = await listHostedAgentConfigs(db, machineId);
  const minimum = agentsMinimum(hosted.map(agentNeedsOf));
  if (hosted.length && !sizeMeets(machineSize(machine), minimum)) {
    throw new MachineError(
      409,
      `this machine's agents need at least ${sizeLabel(minimum)}; move them or turn their browser off or their subscription to a model first`,
    );
  }
}

/**
 * Refuses a machine whose emptied pool may hold a container again: an agent that is not among those
 * whose starts are held since came to run in it. The caller has the machine locked, which keeps any
 * other agent from being placed on it.
 */
async function assertPoolEmptied(
  client: Queryable,
  machine: MachineRow,
  heldAgents: ReadonlySet<string>,
): Promise<void> {
  const instances = await listMachineInstances(client, machine.id, []);
  if (instances.some((instance) => !heldAgents.has(instance.agent_id))) {
    throw new MachineChangedError(machine.name);
  }
}

/** Whether two reads of a machine hold the same name, tier, size, and disk cap: all that a change writes. */
function hasSameSettings(one: MachineRow, other: MachineRow): boolean {
  return (
    one.name === other.name &&
    one.box === other.box &&
    one.cpu === other.cpu &&
    one.memory_mib === other.memory_mib &&
    one.max_workspace_mib === other.max_workspace_mib
  );
}

/** A machine before and after a change. */
type MachineChange = { before: MachineRow; after: MachineRow };

/**
 * Writes a machine's name, tier, size, and disk cap in the transaction of `client`, with every
 * refusal there is whatever its pool holds: its execution target's, that of a size below the minimum
 * of an agent on it, and the database's, of a name another machine has or by an extension's trigger.
 * Null when there is no such machine.
 */
async function updateLockedMachine(
  client: Queryable,
  { policy }: MachineServices,
  key: MachineKey,
  machine: MachineInput,
): Promise<MachineChange | null> {
  const current = await lockMachine(client, key.org_id, key.id);
  if (current === null) {
    return null;
  }
  await resolveTarget(client, policy.targets, { orgId: key.org_id, machineId: key.id }, "write");
  await assertMeetsAgents(client, key.id, machine);
  try {
    const after = await updateMachine(client, key, machine, new Date());
    return { before: machineFromRow(current), after: machineFromRow(after) };
  } catch (error) {
    throw isUniqueViolation(error) ? nameConflict(machine) : error;
  }
}

/**
 * Writes a machine as `updateLockedMachine` does, when it is still as `read`: the change was made from
 * that read, so one saved since is not written over, and the write is refused. With `heldAgents`,
 * the agents whose starts wait since the machine's pool was emptied for a smaller size, it is refused
 * too when another agent came to run there. Null when there is no such machine.
 */
async function writeMachine(
  services: MachineServices,
  read: MachineRow,
  machine: MachineInput,
  heldAgents: ReadonlySet<string> | null,
): Promise<MachineChange | null> {
  return withTransaction(services.db, async (client) => {
    const change = await updateLockedMachine(client, services, { org_id: read.org_id, id: read.id }, machine);
    if (change === null) {
      return null;
    }
    if (!hasSameSettings(read, change.before)) {
      throw new MachineChangedError(read.name);
    }
    if (heldAgents !== null) {
      await assertPoolEmptied(client, change.before, heldAgents);
    }
    return change;
  });
}

/**
 * Changes a machine as it was when `current` was read. A smaller size is written once its pool is
 * empty, with every start in it waiting, so the pool allows no more than the size from then on; it
 * is refused while an instance works there. The write is tried before anything stops, so one that is
 * refused whatever the pool holds stops nothing. Null when there is no such machine.
 */
async function resizeMachine(
  services: MachineServices,
  current: MachineRow,
  machine: MachineInput,
): Promise<MachineChange | null> {
  const { db, containers } = services;
  if (containers === null || !isMadeSmaller(current, machine)) {
    return writeMachine(services, current, machine, null);
  }
  const key = { org_id: current.org_id, id: current.id };
  if ((await tryInTransaction(db, (client) => updateLockedMachine(client, services, key, machine))) === null) {
    return null;
  }
  return containers.withEmptyPool(current, (heldAgents) => writeMachine(services, current, machine, heldAgents));
}

/**
 * Deletes a machine no agent depends on. One that hosts an agent, stores its home or runs its
 * container is refused, and so is the organisation's last machine. Null when there is no such machine.
 */
async function dropMachine({ db, containers }: MachineServices, member: MachineMember, machineId: string): Promise<MachineRow | null> {
  const orgId = member.membership.id;
  return withTransaction(db, async (client) => {
    await lockOrg(client, orgId);
    const current = await lockMachine(client, orgId, machineId);
    if (current === null) {
      return null;
    }
    await assertNothingLeftOn(client, machineFromRow(current), member.userId);
    if (!(await orgHasOtherMachines(client, orgId, machineId))) {
      throw new MachineError(409, "an organisation keeps at least one machine");
    }
    if (containers) await enqueueCleanup(client, await containers.cleanupTarget(client, orgId, machineId));
    await deleteMachine(client, machineId);
    return machineFromRow(current);
  });
}

/** Adds a machine, within the policy's machine cap. */
export async function createMachine(
  services: MachineServices,
  member: MachineMember,
  input: MachineBody,
): Promise<MachineItem> {
  assertManagesMachines(member);
  const orgId = member.membership.id;
  const machine = await addMachine(
    services,
    orgId,
    validateMachineInput(input),
    input.execution_target,
  );
  return viewMachine(services.db, member, machine.id);
}

/**
 * Changes a machine. A smaller size stops the instances in its pool first, and is refused while one
 * works; a larger one replaces each container once its instance is idle.
 */
export async function changeMachine(
  services: MachineServices,
  member: MachineMember,
  machineId: string,
  input: MachineBody,
): Promise<MachineItem> {
  assertManagesMachines(member);
  const orgId = member.membership.id;
  const current = await getMachine(services.db, orgId, machineId);
  if (current === null) {
    throw new MachineError(404, "machine not found");
  }
  await executionLimits(services.policy, orgId);
  if (input.execution_target !== undefined) throw new MachineError(422, "a machine cannot change execution target");
  const machine = machineFromRow(current);
  const changed = await resizeMachine(services, machine, validateMachineInput(input, machine));
  if (changed === null) {
    throw new MachineError(404, "machine not found");
  }
  if (machineSizeChanged(changed.before, changed.after)) {
    await services.containers?.machineChanged(machineId);
  }
  return viewMachine(services.db, member, machineId);
}

/** Deletes a machine that hosts no agent and stores no home, with its directory. */
export async function removeMachine(
  services: MachineServices,
  member: MachineMember,
  machineId: string,
): Promise<void> {
  assertManagesMachines(member);
  if ((await dropMachine(services, member, machineId)) === null) {
    throw new MachineError(404, "machine not found");
  }
  if (services.containers) await processCleanup(services.db, services.containers, machineId);
}
