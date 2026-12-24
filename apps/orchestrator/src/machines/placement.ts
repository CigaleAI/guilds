import { eligibleMachines, resolveTarget, type ExecutionTargets, type ExecutionTarget } from "../policy/targets.js";
import { listMachineSlots, lockAgentPlacement, lockOrgMachines } from "../db/machines.js";
import { insertAgentMove, lockAgentInstances, moveAgentInstances } from "../db/instances.js";
import type { AgentMoveWorker } from "../db/schema/index.js";
import { type Queryable, withTransaction } from "../db/pg.js";
import { assertCanPlaceAgents, type OrgPolicy } from "../policy/index.js";
import { assertCanPlaceOn } from "./access.js";
import {
  agentMinimum,
  agentNeedsOf,
  belowMinimumMessage,
  carriesHarness,
  harnessMissingMessage,
  lowestFreeSlot,
  MachineError,
  machineFromRow,
  machineSize,
  sizeMeets,
  type AgentNeeds,
  type MachineRow,
} from "./index.js";

/** The target policy, slot cap and effective agent requirements checked on a move. */
export type AgentMoveLimits = {
  targets?: ExecutionTargets | undefined;
  executionTarget?: string | undefined;
  maxAgentsPerMachine?: number | null;
  needs?: AgentNeeds;
  /** The worker holding both machines' homes: the instances go `moving` and an `agent_moves` row records it. */
  worker?: AgentMoveWorker;
};

/** Where an agent was and where it is, after a move. */
export type MoveAgentResult = {
  from: { machineId: string; slot: number };
  to: { machineId: string; slot: number };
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

/** The lowest slot free on a machine, under `ceiling` agents; a full machine is refused. */
export async function freeSlot(
  db: Queryable,
  machine: MachineRow,
  ceiling: number | undefined,
): Promise<number> {
  const slot = lowestFreeSlot(await listMachineSlots(db, machine.id), ceiling);
  if (slot === null) {
    throw new MachineError(409, `machine ${machine.name} is full`);
  }
  return slot;
}

/**
 * Starts a move of an agent, every instance with it, to another machine of its organisation: one
 * transaction sets the agent's machine and each instance's machine and lowest free slot there, the
 * instances `moving`, and records the move in `agent_moves` with the worker that holds the homes.
 * The homes move next; `finishAgentMove` ends it. `needs` is what the agent has on once moved, its
 * saved config's when omitted. Returns where its primary was and is; null when there is no such agent.
 */
export async function moveAgent(
  db: Queryable,
  agentId: string,
  machineId: string,
  options: AgentMoveLimits = {},
): Promise<MoveAgentResult | null> {
  return withTransaction(db, async (client) => {
    const agent = await lockAgentPlacement(client, agentId);
    if (!agent) {
      return null;
    }
    const target = await resolveTarget(client, options.targets, {
      orgId: agent.org_id, guildId: agent.guild_id, machineId, requested: options.executionTarget,
    }, "write");
    if (target && !target.machineIds.includes(agent.machine_id)) {
      throw new MachineError(409, "source machine is outside the guild's execution target");
    }
    const from = { machineId: agent.machine_id, slot: agent.machine_slot };
    if (from.machineId === machineId) {
      return { from, to: from };
    }
    const needs = options.needs ?? agentNeedsOf(agent.config);
    const machine = await placementMachine(client, { orgId: agent.org_id, target }, machineId, needs);
    const instances = await lockAgentInstances(client, agentId);
    const unsettled = instances.find((instance) => instance.state === "provisioning" || instance.state === "removing");
    if (unsettled) {
      throw new MachineError(409, `an instance of this agent is ${unsettled.state}; retry its add or removal first`);
    }
    const taken = await listMachineSlots(client, machine.id);
    const ceiling = options.maxAgentsPerMachine ?? undefined;
    const slots: number[] = [];
    for (let index = 0; index < instances.length; index += 1) {
      const slot = lowestFreeSlot([...taken, ...slots], ceiling);
      if (slot === null) {
        throw new MachineError(409, `machine ${machine.name} is full`);
      }
      slots.push(slot);
    }
    await moveAgentInstances(client, agentId, machine.id, instances.map((instance, index) => ({
      instanceId: instance.id, slot: slots[index] ?? 0,
    })));
    if (options.worker) {
      await insertAgentMove(client, { agentId, fromMachineId: from.machineId, toMachineId: machine.id, worker: options.worker });
    }
    const primary = instances.findIndex((instance) => instance.id === agentId);
    return { from, to: { machineId: machine.id, slot: slots[primary] ?? slots[0] ?? 0 } };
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

/** The machine an agent goes on, the policy's cap on agents there, and whether it changes machine. */
export type Placement = {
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
 * one more agent and host no agent of a guild the user cannot see.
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
    return { executionTarget: target?.id, machine, maxAgentsPerMachine: null, moves: false };
  }
  await assertCanPlaceOn(db, orgId, machine.id, userId);
  const maxAgentsPerMachine = await assertCanPlaceAgents(policy, db, orgId, { machineId: machine.id, agents: request.instances ?? 1 });
  return { executionTarget: target?.id, machine, maxAgentsPerMachine, moves: true };
}
