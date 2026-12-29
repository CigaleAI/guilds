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
  listMachines,
  lockMachine,
  machineHoldsInstances,
  machineHostsAgents,
  orgHasOtherMachines,
  updateMachine,
} from "../db/machines.js";
import { lockOrg, type OrgMembershipRow } from "../db/orgs.js";
import { isUniqueViolation, type Queryable, withTransaction } from "../db/pg.js";
import { modelSourceOf, type ModelSource } from "../db/schema/index.js";
import type { AgentMachines } from "../generation/machines.js";
import { canManageSettings } from "../organisations/index.js";
import { executionLimits, machineCap, type OrgPolicy } from "../policy/index.js";
import { visibleGuildIds } from "./access.js";
import {
  agentNeedsOf,
  agentsMinimum,
  allocatedWorkspaceMib,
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
  containers: Pick<AgentMachines, "machineChanged" | "deleteMachine" | "cleanupTarget"> | null;
};

/** A member of the organisation acting on its machines: their membership, and who they are. */
export type MachineMember = { membership: OrgMembershipRow; userId: string };

/** An agent on a machine as the viewer sees it: who it is, its guild, its model source, and what it runs there. */
export type MachineItemAgent = Pick<MachineAgent, "id" | "name" | "guild_id" | "guild_name" | "browser" | "instances"> & {
  model_source: ModelSource["kind"];
};

/**
 * A machine as the operator app shows it: its size, the agents on it, their planned load (the sum
 * of their minimums), and its disk with what its agents' own caps reserve of it. Agents of guilds
 * the viewer cannot see count toward the planned load, the reserved disk, and `hidden_agents`,
 * with no name or guild.
 */
export type MachineItem = Pick<MachineRow, "id" | "name" | "box" | "max_workspace_mib" | "workspace_mib" | "harnesses"> &
  MachineSize & {
    allocated_workspace_mib: number;
    planned_cpu: number;
    planned_mib: number;
    agents: MachineItemAgent[];
    hidden_agents: number;
    /** How many instances the hidden agents have. */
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
    allocated_workspace_mib: allocatedWorkspaceMib(machine.agents),
    harnesses: machine.harnesses,
    planned_cpu: planned.cpu,
    planned_mib: planned.memory_mib,
    agents: visible.map((agent) => ({
      id: agent.id,
      name: agent.name,
      guild_id: agent.guild_id,
      guild_name: agent.guild_name,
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

/**
 * Changes a machine's name, tier, size, or disk cap. A size below the minimum of an agent on the
 * machine is refused. Returns the machine before and after the change, or null when there is none.
 */
async function resizeMachine(
  { db, policy }: MachineServices,
  orgId: string,
  machineId: string,
  machine: MachineInput,
): Promise<{ before: MachineRow; after: MachineRow } | null> {
  try {
    return await withTransaction(db, async (client) => {
      const current = await lockMachine(client, orgId, machineId);
      if (current === null) {
        return null;
      }
      await resolveTarget(client, policy.targets, { orgId, machineId }, "write");
      const hosted = await listHostedAgentConfigs(client, machineId);
      const minimum = agentsMinimum(hosted.map(agentNeedsOf));
      if (hosted.length && !sizeMeets(machineSize(machine), minimum)) {
        throw new MachineError(
          409,
          `this machine's agents need at least ${sizeLabel(minimum)}; move them or turn their browser off or their subscription to a model first`,
        );
      }
      const after = await updateMachine(
        client,
        { org_id: orgId, id: machineId },
        machine,
        new Date(),
      );
      return { before: machineFromRow(current), after: machineFromRow(after) };
    });
  } catch (error) {
    throw isUniqueViolation(error) ? nameConflict(machine) : error;
  }
}

/**
 * Deletes a machine no agent sits on. One that still hosts agents is refused, and so are one that
 * still stores a home or runs an instance of an agent now on another machine, and the
 * organisation's last machine. Null when there is no such machine.
 */
async function dropMachine({ db, containers }: MachineServices, orgId: string, machineId: string): Promise<MachineRow | null> {
  return withTransaction(db, async (client) => {
    await lockOrg(client, orgId);
    const current = await lockMachine(client, orgId, machineId);
    if (current === null) {
      return null;
    }
    if (await machineHostsAgents(client, machineId)) {
      throw new MachineError(409, "agents are on this machine; move or delete them first");
    }
    if (await machineHoldsInstances(client, machineId)) {
      throw new MachineError(409, "this machine still stores the homes of agents that moved to another; it can be deleted once they are");
    }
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

/** Changes a machine; a new size restarts the instances on it. */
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
  const changed = await resizeMachine(
    services,
    orgId,
    machineId,
    validateMachineInput(input, machineFromRow(current)),
  );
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
  if ((await dropMachine(services, member.membership.id, machineId)) === null) {
    throw new MachineError(404, "machine not found");
  }
  if (services.containers) await processCleanup(services.db, services.containers, machineId);
}
