import { eligibleMachines, resolveTarget, type ExecutionTargets, type ExecutionTarget } from "../policy/targets.js";
import { countMachineInstances, lockAgentPlacement, lockOrgMachines } from "../db/machines.js";
import { lockAgentInstances, setAgentMachine } from "../db/instances.js";
import { type Queryable, withTransaction } from "../db/pg.js";
import { assertCanPlaceAgents, type OrgPolicy } from "../policy/index.js";
import { assertCanPlaceOn } from "./access.js";
import {
  agentMinimum,
  agentNeedsOf,
  belowMinimumMessage,
  carriesHarness,
  harnessMissingMessage,
  MachineError,
  machineFromRow,
  machineSize,
  sizeMeets,
  type AgentNeeds,
  type MachineRow,
} from "./index.js";

/**
 * The target policy, instance cap and effective agent requirements checked when an agent changes
 * machine, and the user who places it: the machine then holds no agent of a guild they cannot see.
 * No `placedBy` is the platform's own assignment, which that rule does not hold.
 */
export type MachineAssignmentLimits = {
  placedBy?: string;
  targets?: ExecutionTargets | undefined;
  executionTarget?: string | undefined;
  maxAgentsPerMachine?: number | null;
  needs?: AgentNeeds;
};

/** What an agent with these needs is called in a refusal. */
function needsLabel(needs: AgentNeeds): string {
  if (needs.harness !== null) {
    return "a subscription agent";
  }
  return needs.browser ? "a browser agent" : "an agent";
}

function machineChoiceError(machineId: string | null | undefined, count: number, target?: ExecutionTarget): MachineError {
  if (machineId) return new MachineError(422, "machine_id names no machine of this organisation");
  if (target) return new MachineError(422, count ? "choose an eligible machine" : "no eligible machine");
  return new MachineError(
    422,
    count ? "machine_id is required: the organisation has more than one machine" : "the organisation has no machine",
  );
}

/**
 * The machine an agent goes on, locked with the organisation's other machines: the one named, or
 * the only eligible machine when none is. Refuses a machine below the agent's minimum, and
 * one whose image lacks the harness its turns run on.
 */
export async function placementMachine(
  db: Queryable,
  { orgId, target }: { orgId: string; target: ExecutionTarget | undefined },
  machineId: string | null | undefined,
  needs: AgentNeeds,
): Promise<MachineRow> {
  const rows = eligibleMachines(await lockOrgMachines(db, orgId), target);
  const row = machineId ? rows.find((item) => item.id === machineId) : rows.length === 1 ? rows[0] : undefined;
  if (!row) throw machineChoiceError(machineId, rows.length, target);
  const machine = machineFromRow(row);
  if (!sizeMeets(machineSize(machine), agentMinimum(needs))) {
    throw new MachineError(
      422,
      `${belowMinimumMessage(needsLabel(needs), needs, machine)}. Pick a larger machine, or resize ${machine.name} under Settings, Machines`,
    );
  }
  if (needs.harness !== null && !carriesHarness(machine, needs.harness)) {
    throw new MachineError(
      422,
      `${harnessMissingMessage(needsLabel(needs), needs.harness, machine)}. Pick another machine, or build the runtime image with it`,
    );
  }
  return machine;
}

/** Refuses a machine that `added` more instances put above `maxAgentsPerMachine`; null caps none. */
export async function assertMachineHasRoom(
  db: Queryable,
  machine: MachineRow,
  added: number,
  maxAgentsPerMachine: number | null,
): Promise<void> {
  if (maxAgentsPerMachine !== null && (await countMachineInstances(db, machine.id)) + added > maxAgentsPerMachine) {
    throw new MachineError(409, `machine ${machine.name} is full`);
  }
}

/**
 * Assigns an agent, every instance with it, to another machine of its organisation: one
 * transaction sets the agent's machine and each instance's.
 * Each instance runs in the new machine's pool from its next start; its home stays where it is.
 * `needs` is what the agent has on from then on, its saved config's when omitted. False when there
 * is no such agent.
 */
export async function assignMachine(
  db: Queryable,
  agentId: string,
  machineId: string,
  options: MachineAssignmentLimits = {},
): Promise<boolean> {
  return withTransaction(db, async (client) => {
    const agent = await lockAgentPlacement(client, agentId);
    if (!agent) {
      return false;
    }
    const target = await resolveTarget(client, options.targets, {
      orgId: agent.org_id, guildId: agent.guild_id, machineId, requested: options.executionTarget,
    }, "write");
    if (target && !target.machineIds.includes(agent.machine_id)) {
      throw new MachineError(409, "source machine is outside the guild's execution target");
    }
    if (agent.machine_id === machineId) {
      return true;
    }
    const needs = options.needs ?? agentNeedsOf(agent.config);
    const machine = await placementMachine(client, { orgId: agent.org_id, target }, machineId, needs);
    if (options.placedBy !== undefined) {
      await assertCanPlaceOn(client, agent.org_id, machine.id, options.placedBy);
    }
    const instances = await lockAgentInstances(client, agentId);
    await assertMachineHasRoom(client, machine, instances.length, options.maxAgentsPerMachine ?? null);
    await setAgentMachine(client, agentId, machine.id);
    return true;
  });
}

/** What placements are decided through, built once from the app's services. */
export type PlacementServices = { db: Queryable; policy: OrgPolicy };

/** What an agent's placement is decided over: the `machine_id` a request names, the agent's needs, and its machine now. */
export type PlacementRequest = {
  guildId: string;
  requested: string | null | undefined;
  needs: AgentNeeds;
  machineId?: string;
  /** The instances the placement seats: a move counts every instance of the agent; 1 when left out. */
  instances?: number;
};

/** The machine an agent goes on, who places it there, the policy's cap on agents there, and whether it changes machine. */
export type Placement = {
  placedBy: string;
  executionTarget: string | undefined;
  machine: MachineRow;
  maxAgentsPerMachine: number | null;
  moves: boolean;
};

/** A request's `machine_id`: a machine id, or null when the request names none. */
export function validateMachineId(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!value) {
    throw new MachineError(422, "machine_id must be a machine id");
  }
  return value;
}

/**
 * The machine an agent goes on, with the policy's per-machine cap: the one named, else the agent's
 * current one, else the only eligible one. A machine other than the current one must take
 * one more agent, and no agent of a guild the user cannot see is tied to it. The answer holds no
 * lock: the transaction that writes the placement checks the machine again under its own.
 */
export async function placeAgent(
  services: PlacementServices,
  orgId: string,
  userId: string,
  request: PlacementRequest,
): Promise<Placement> {
  const { db, policy } = services;
  const named = validateMachineId(request.requested) ?? request.machineId;
  const target = await resolveTarget(db, policy.targets, {
    orgId, guildId: request.guildId, machineId: named,
  }, "preview");
  if (target && request.machineId && !target.machineIds.includes(request.machineId)) {
    throw new MachineError(409, "source machine is outside the guild's execution target");
  }
  const machine = await placementMachine(db, { orgId, target }, named, request.needs);
  if (machine.id === request.machineId) {
    return { placedBy: userId, executionTarget: target?.id, machine, maxAgentsPerMachine: null, moves: false };
  }
  await assertCanPlaceOn(db, orgId, machine.id, userId);
  const maxAgentsPerMachine = await assertCanPlaceAgents(policy, db, orgId, { machineId: machine.id, agents: request.instances ?? 1 });
  return { placedBy: userId, executionTarget: target?.id, machine, maxAgentsPerMachine, moves: true };
}
