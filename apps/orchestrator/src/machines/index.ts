import { type InstanceId } from "../lib/instance-ids.js";
import path from "node:path";
import { Type, type Static } from "typebox";
import { NAME_RE } from "../lib/names.js";
import { numberOrNull, positiveIntegerUpTo } from "../lib/numbers.js";
import { SETTING_LIMITS } from "../lib/setting-limits.js";
import { HARNESS_INFO, isHarness } from "../coding/harnesses.js";
import type { MachineAgentQueryRow, MachineQueryRow, MachineWithAgentsQueryRow } from "../db/machines.js";
import {
  DEFAULT_MACHINE_BOX,
  DEFAULT_MACHINE_MAX_WORKSPACE_MIB,
  modelSourceOf,
  type AgentConfig,
  type Harness,
} from "../db/schema/index.js";

/**
 * An organisation's machines (docs/concepts/machines.md): one resource pool and
 * one host directory each, sized by a tier. Every agent sits on one machine of its organisation,
 * and each of its instances runs in a container of its own in that machine's pool.
 */

/** A machine's tier: `standard` and `code` have fixed sizes, `custom` its own. */
export const MACHINE_BOXES = ["standard", "code", "custom"] as const;
export type MachineBox = (typeof MACHINE_BOXES)[number];

export type MachineSize = { cpu: number; memory_mib: number };

/** The size of each fixed tier. A custom machine carries its own. */
export const MACHINE_TIERS: Record<Exclude<MachineBox, "custom">, MachineSize> = {
  standard: { cpu: 1, memory_mib: 2048 },
  code: { cpu: 2, memory_mib: 4096 },
};

/** A custom machine's size: CPUs in quarter steps and memory in MiB, each within these bounds. */
export const CUSTOM_MIN_CPU = 0.5;
export const CUSTOM_MAX_CPU = 8;
export const CUSTOM_CPU_STEP = 0.25;
export const CUSTOM_MIN_MEMORY_MIB = 512;
export const CUSTOM_MAX_MEMORY_MIB = 8192;

/**
 * Machine sizing (docs/concepts/machines.md#machine-sizing). The smallest machine an
 * agent runs on, by what it has on: every agent has `base`, `browser` raises it, and `harness`
 * raises it for a subscription agent, whose harness runs every turn. An agent's minimum is the
 * largest of these, CPUs and memory each, not their sum: Chrome and the harness only run while
 * the agent works. Placement refuses a machine below the minimum.
 */
export const AGENT_MINIMUMS = {
  base: { cpu: 0.5, memory_mib: 256 },
  browser: { cpu: 1, memory_mib: 2048 },
  harness: { cpu: 2, memory_mib: 4096 },
} as const satisfies Record<string, MachineSize>;

/**
 * How far a machine's agents may oversubscribe it before placement warns: the sum of their
 * minimums against these multiples of its CPUs and memory. Few agents work at once, so a machine
 * takes more than it could run together. Memory gets the lower factor: too little CPU slows agents
 * down, too little memory gets their processes killed. Past either, placement warns; it never refuses.
 */
export const OVERCOMMIT = { cpu: 5, memory: 3 } as const;

/**
 * What an agent needs of its machine: Chrome, and the harness CLI its every turn runs on, which
 * the runtime image must carry: a subscription agent's, else null.
 */
export type AgentNeeds = { browser: boolean; harness: Harness | null };

/** What an agent with this config needs of its machine. */
export function agentNeedsOf(config: Pick<AgentConfig, "browser" | "model" | "harness">): AgentNeeds {
  return {
    browser: config.browser,
    harness: modelSourceOf(config).kind === "subscription" ? config.harness : null,
  };
}

/** A refused machine request or placement, with the HTTP status it answers with. */
export class MachineError extends Error {
  status: 403 | 404 | 409 | 422;

  constructor(status: 403 | 404 | 409 | 422, message: string) {
    super(message);
    this.name = "MachineError";
    this.status = status;
  }
}

/** A machine is not made smaller while instances on it, or in its pool, work: their containers are never stopped for it. */
export class MachineBusyError extends MachineError {
  constructor(machineName: string, working: number) {
    const [count, end] = working === 1 ? ["1 instance is", "it ends"] : [`${working} instances are`, "they end"];
    super(409, `${machineName} cannot be made smaller while ${count} working on it; try again once ${end}, or cancel the work first`);
    this.name = "MachineBusyError";
  }
}

/** What a machine runs, or one of its settings, changed while a change of it was being saved, so that change was not written. */
export class MachineChangedError extends MachineError {
  constructor(machineName: string) {
    super(409, `${machineName} changed while this change was being saved, and the change was not written; try again`);
    this.name = "MachineChangedError";
  }
}

/** A machine as the domain reads it: its custom CPUs as a number, and the harnesses it carries. */
export type MachineRow = Omit<MachineQueryRow, "cpu" | "harnesses"> & {
  cpu: number | null;
  /** The coding harness CLIs its image carries; null until a container first started in its pool. */
  harnesses: Harness[] | null;
};

/** An agent on a machine, as the machine listing carries it. */
export type MachineAgent = MachineAgentQueryRow;

/** A machine with the agents tied to it, and the disk the homes it stores reserve. */
export type MachineWithAgents = MachineRow &
  Pick<MachineWithAgentsQueryRow, "allocated_workspace_mib"> & { agents: MachineAgent[] };

export function isMachineBox(value: string): value is MachineBox {
  return MACHINE_BOXES.some((box) => box === value);
}

/** The fields of a machine its size is read from. */
export type SizedMachine = Pick<MachineRow, "box" | "cpu" | "memory_mib">;

/** The CPUs and memory a machine runs with: its tier's, or a custom machine's own. */
export function machineSize(machine: SizedMachine): MachineSize {
  if (machine.box === "custom") {
    return { cpu: Number(machine.cpu), memory_mib: Number(machine.memory_mib) };
  }
  return { ...MACHINE_TIERS[machine.box] };
}

/** Whether a change replaces the containers of the machine's instances: another tier, CPUs, or memory. */
export function machineSizeChanged(before: MachineRow, after: MachineRow): boolean {
  const from = machineSize(before);
  const to = machineSize(after);
  return before.box !== after.box || from.cpu !== to.cpu || from.memory_mib !== to.memory_mib;
}

/** Whether a change gives a machine fewer CPUs or less memory, and so its pool a lower limit. */
export function isMadeSmaller(before: SizedMachine, after: SizedMachine): boolean {
  return !sizeMeets(machineSize(after), machineSize(before));
}

/** The largest of these sizes, CPUs and memory each. */
function largestSize(parts: readonly MachineSize[]): MachineSize {
  return {
    cpu: Math.max(...parts.map((part) => part.cpu)),
    memory_mib: Math.max(...parts.map((part) => part.memory_mib)),
  };
}

/** The smallest machine an agent runs on: the largest of the minimums of what it has on. */
export function agentMinimum(needs: AgentNeeds): MachineSize {
  return largestSize([
    AGENT_MINIMUMS.base,
    ...(needs.browser ? [AGENT_MINIMUMS.browser] : []),
    ...(needs.harness !== null ? [AGENT_MINIMUMS.harness] : []),
  ]);
}

/**
 * The ceiling of one instance's container: the tier its agent's kind is sized for, `code` for a
 * subscription agent, whose harness runs every turn, else `standard`; never above its machine.
 */
export function instanceCeiling(needs: AgentNeeds, machine: MachineSize): MachineSize {
  const tier = needs.harness === null ? MACHINE_TIERS.standard : MACHINE_TIERS.code;
  return { cpu: Math.min(tier.cpu, machine.cpu), memory_mib: Math.min(tier.memory_mib, machine.memory_mib) };
}

/** The smallest machine every one of these agents runs on. */
export function agentsMinimum(agents: readonly AgentNeeds[]): MachineSize {
  return largestSize([AGENT_MINIMUMS.base, ...agents.map(agentMinimum)]);
}

/** Whether the runtime image carries the harness; a machine whose container never started is taken to. */
export function carriesHarness(machine: Pick<MachineRow, "harnesses">, harness: Harness): boolean {
  return machine.harnesses === null || machine.harnesses.includes(harness);
}

/** Why an agent whose turns run on a harness cannot go on a machine whose image lacks it. */
export function harnessMissingMessage(what: string, harness: Harness, machine: Pick<MachineRow, "name">): string {
  return `${what} runs on ${HARNESS_INFO[harness].label}, which ${machine.name}'s image does not carry`;
}

/** Whether a machine of this size meets a minimum, CPUs and memory both. */
export function sizeMeets(size: MachineSize, minimum: MachineSize): boolean {
  return size.cpu >= minimum.cpu && size.memory_mib >= minimum.memory_mib;
}

/** An amount of memory in words: "512 MiB", "4 GiB". */
export function memoryLabel(mib: number): string {
  const gib = mib / 1024;
  return mib < 1024 ? `${mib} MiB` : `${Number.isInteger(gib) ? gib : gib.toFixed(1)} GiB`;
}

/** A size in words: "2 CPUs and 4 GiB". */
export function sizeLabel(size: MachineSize): string {
  return `${size.cpu} ${size.cpu === 1 ? "CPU" : "CPUs"} and ${memoryLabel(size.memory_mib)}`;
}

/** Why an agent cannot go on a machine below its minimum. */
export function belowMinimumMessage(what: string, needs: AgentNeeds, machine: Pick<MachineRow, "name" | "box" | "cpu" | "memory_mib">): string {
  return `${what} needs a machine with at least ${sizeLabel(agentMinimum(needs))}; ${machine.name} has ${sizeLabel(machineSize(machine))}`;
}

/** Each agent once per instance it has: what a machine's load and room count. */
export function agentsByInstance<T extends Pick<MachineAgent, "instances">>(agents: readonly T[]): T[] {
  return agents.flatMap((agent) => Array.from({ length: agent.instances }, () => agent));
}

/** A machine's planned load: the sum of its agents' minimums. */
export function plannedLoad(agents: readonly AgentNeeds[]): MachineSize {
  return agents.reduce(
    (sum, agent) => {
      const minimum = agentMinimum(agent);
      return { cpu: sum.cpu + minimum.cpu, memory_mib: sum.memory_mib + minimum.memory_mib };
    },
    { cpu: 0, memory_mib: 0 },
  );
}

/** The planned load a machine takes before placement warns: its size times `OVERCOMMIT`. */
export function machineCapacity(size: MachineSize): MachineSize {
  return { cpu: size.cpu * OVERCOMMIT.cpu, memory_mib: size.memory_mib * OVERCOMMIT.memory };
}

export function validateMachineName(value: string): string {
  const name = value.trim();
  if (!NAME_RE.test(name)) {
    throw new MachineError(422, "name must match ^[a-z][a-z0-9-]{0,62}$");
  }
  return name;
}

function validateCustomCpu(value: number | null | undefined): number {
  if (
    value === undefined
    || value === null
    || !Number.isFinite(value)
    || value < CUSTOM_MIN_CPU
    || value > CUSTOM_MAX_CPU
    || !Number.isInteger(value / CUSTOM_CPU_STEP)
  ) {
    throw new MachineError(
      422,
      `cpu must be between ${CUSTOM_MIN_CPU} and ${CUSTOM_MAX_CPU} in steps of ${CUSTOM_CPU_STEP}`,
    );
  }
  return value;
}

function validateCustomMemory(value: number | null | undefined): number {
  if (
    value === undefined
    || value === null
    || !Number.isInteger(value)
    || value < CUSTOM_MIN_MEMORY_MIB
    || value > CUSTOM_MAX_MEMORY_MIB
  ) {
    throw new MachineError(
      422,
      `memory_mib must be an integer between ${CUSTOM_MIN_MEMORY_MIB} and ${CUSTOM_MAX_MEMORY_MIB}`,
    );
  }
  return value;
}

/** A machine's fields as a create or update request sends them; an update leaves out what it keeps. */
export const MachineBodySchema = Type.Object({
  execution_target: Type.Optional(Type.String({ minLength: 1 })),
  name: Type.Optional(Type.String()),
  box: Type.Optional(Type.String()),
  cpu: Type.Optional(Type.Number()),
  memory_mib: Type.Optional(Type.Number()),
  max_workspace_mib: Type.Optional(Type.Number()),
});

export type MachineBody = Static<typeof MachineBodySchema>;

export type MachineInput = {
  name: string;
  box: MachineBox;
  cpu: number | null;
  memory_mib: number | null;
  max_workspace_mib: number;
};

const MACHINE_INPUT_KEYS = new Set(["execution_target", "name", "box", "cpu", "memory_mib", "max_workspace_mib"]);

function rejectUnknownKeys(body: MachineBody): void {
  const unknown = Object.keys(body).filter((key) => !MACHINE_INPUT_KEYS.has(key)).sort();
  if (unknown.length) {
    throw new MachineError(422, `unknown keys: ${unknown.join(", ")}`);
  }
}

function resolveName(body: MachineBody, current: MachineRow | undefined): string {
  if (body.name !== undefined) {
    return validateMachineName(body.name);
  }
  if (current === undefined) {
    throw new MachineError(422, "name is required");
  }
  return current.name;
}

function resolveBox(body: MachineBody, current: MachineRow | undefined): MachineBox {
  const box = body.box ?? current?.box ?? DEFAULT_MACHINE_BOX;
  if (!isMachineBox(box)) {
    throw new MachineError(422, "box must be standard, code, or custom");
  }
  return box;
}

/** A custom machine's size: the body's, else the current custom size. Other tiers carry none. */
function resolveCustomSize(
  body: MachineBody,
  box: MachineBox,
  current: MachineRow | undefined,
): Pick<MachineInput, "cpu" | "memory_mib"> {
  if (box !== "custom") {
    if (body.cpu !== undefined || body.memory_mib !== undefined) {
      throw new MachineError(422, "cpu and memory_mib are only for a custom machine");
    }
    return { cpu: null, memory_mib: null };
  }
  const kept = current?.box === "custom" ? current : undefined;
  return {
    cpu: validateCustomCpu(body.cpu ?? kept?.cpu),
    memory_mib: validateCustomMemory(body.memory_mib ?? kept?.memory_mib),
  };
}

function resolveWorkspaceCap(body: MachineBody, current: MachineRow | undefined): number {
  const cap =
    body.max_workspace_mib ?? current?.max_workspace_mib ?? DEFAULT_MACHINE_MAX_WORKSPACE_MIB;
  return positiveIntegerUpTo(SETTING_LIMITS.machineMaxWorkspaceMib, cap, (reason) => new MachineError(422, `max_workspace_mib ${reason}`));
}

/**
 * A machine's fields from a create or update body. On an update, `current` fills what the body
 * leaves out; a body that names a tier other than custom drops the size, and a custom machine
 * must have one.
 */
export function validateMachineInput(body: MachineBody, current?: MachineRow): MachineInput {
  rejectUnknownKeys(body);
  const box = resolveBox(body, current);
  return {
    name: resolveName(body, current),
    box,
    ...resolveCustomSize(body, box, current),
    max_workspace_mib: resolveWorkspaceCap(body, current),
  };
}

/** A machine row from the database: its numeric CPUs as a number, and the harnesses core knows. */
export function machineFromRow(row: MachineQueryRow): MachineRow {
  return {
    id: row.id,
    org_id: row.org_id,
    name: row.name,
    box: row.box,
    cpu: numberOrNull(row.cpu),
    memory_mib: row.memory_mib,
    max_workspace_mib: row.max_workspace_mib,
    workspace_mib: row.workspace_mib,
    harnesses: row.harnesses === null ? null : row.harnesses.filter(isHarness),
  };
}

/** A machine row with the agents on it and the disk the homes it stores reserve. */
export function machineWithAgentsFromRow(row: MachineWithAgentsQueryRow): MachineWithAgents {
  return {
    ...machineFromRow(row),
    allocated_workspace_mib: row.allocated_workspace_mib,
    agents: row.agents ?? [],
  };
}

/** An instance's home on the host: its folder, named after the instance, in its machine's directory. */
export function agentDirectory(workspaceRoot: string, machineId: string, instanceId: InstanceId): string {
  return path.join(workspaceRoot, machineId, instanceId);
}
