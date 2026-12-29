import { createHash } from "node:crypto";
import type { AgentId, InstanceId } from "../lib/instance-ids.js";
import { machineSize, type MachineBox, type MachineRow } from "../machines/index.js";
import { daemonTokenFingerprint } from "./daemon-token.js";
import {
  SandboxError,
  type SandboxHandle,
  type SandboxInfo,
  type SandboxLabels,
  type SandboxPool,
  type SandboxResource,
} from "./sdk.js";

/**
 * An instance's runtime: the container it runs in, one per instance. The container belongs to the
 * pool of the instance's machine, has a ceiling of its own, and mounts the instance's home alone.
 */

/** A machine as the pool its instances' containers belong to: its id, organisation, tier, and size. */
export type MachineSpec = {
  id: string;
  orgId: string;
  box: MachineBox;
  cpu: number;
  memoryMib: number;
};

/** A machine row as the pool its instances' containers belong to. */
export function machineSpec(machine: Pick<MachineRow, "id" | "org_id" | "box" | "cpu" | "memory_mib">): MachineSpec {
  const size = machineSize(machine);
  return { id: machine.id, orgId: machine.org_id, box: machine.box, cpu: size.cpu, memoryMib: size.memory_mib };
}

/** What an instance's container is created from. */
export type RuntimeSpec = {
  agentId: AgentId;
  instanceId: InstanceId;
  /** The machine whose pool the container belongs to. */
  machine: MachineSpec;
  /** The machine under whose directory the instance's home is stored. */
  homeMachineId: string;
  /** The container's own ceiling. */
  cpu: number;
  memoryMib: number;
};

/** Which container: the instance it runs, and the machine whose pool it is in. */
export type RuntimeKey = { instanceId: InstanceId; machineId: string };

/** An instance's running container, and the creation its label names. */
export type StartedRuntime = { sandbox: SandboxHandle; creation: string };

/** A container the provider lists, in any state. One that names no instance serves a whole machine. */
export type RuntimeContainer = {
  sandboxId: string;
  hostId: string | null;
  instanceId: string | null;
  machineId: string;
  creation: string | null;
  running: boolean;
};

/**
 * Which container holds an instance's identity cannot be established, so the instance does not
 * start: a second container could then run on its home.
 */
export class RuntimeOwnershipError extends SandboxError {
  constructor(instanceId: string, reason: string) {
    super(`instance ${instanceId} is unavailable: ${reason}`);
    this.name = "RuntimeOwnershipError";
  }
}

/** The fewest processes and threads a pool allows, and how many it allows per MiB of its memory. */
const POOL_MIN_PROCESSES = 4096;
const POOL_PROCESSES_PER_MIB = 2;

/**
 * The pool a machine's containers share: named after the machine, with its size. Its process limit
 * follows its memory, which is what bounds how many processes it can run.
 */
export function machinePool(machine: MachineSpec): SandboxPool {
  return {
    name: machine.id,
    cpu: machine.cpu,
    memoryMib: machine.memoryMib,
    maxProcesses: Math.max(POOL_MIN_PROCESSES, machine.memoryMib * POOL_PROCESSES_PER_MIB),
  };
}

/** An image reference as a label value: references are too long, and hold characters labels refuse. */
export function imageFingerprint(image: string): string {
  return createHash("sha256").update(image).digest("hex").slice(0, 16);
}

/** What a container is created with besides its instance: the creation it belongs to, its image, its daemon's token, and its host. */
export type RuntimeOrigin = { creation: string; image: string; token: string; hostId?: string | undefined };

/** The labels an instance's container carries. */
export type RuntimeLabels = {
  machine_id: string;
  instance_id: string;
  agent_id: string;
  org_id: string;
  cpu: string;
  memory: string;
  creation: string;
  image: string;
  daemon_token: string;
  host_id?: string;
};

export function runtimeLabels(spec: RuntimeSpec, origin: RuntimeOrigin): RuntimeLabels {
  const resource = runtimeResource(spec);
  return {
    machine_id: spec.machine.id,
    instance_id: spec.instanceId,
    agent_id: spec.agentId,
    org_id: spec.machine.orgId,
    cpu: resource.cpu,
    memory: resource.memory,
    creation: origin.creation,
    image: imageFingerprint(origin.image),
    daemon_token: daemonTokenFingerprint(origin.token),
    ...(origin.hostId ? { host_id: origin.hostId } : {}),
  };
}

export function runtimeResource(spec: Pick<RuntimeSpec, "cpu" | "memoryMib">): SandboxResource {
  return { cpu: String(spec.cpu), memory: `${spec.memoryMib}Mi` };
}

/** Whether a container is the one these labels would create: every label the same, its creation aside. */
export function runtimeMatches(found: SandboxLabels | undefined, wanted: SandboxLabels): boolean {
  return found !== undefined
    && Object.entries(wanted).every(([name, value]) => name === "creation" || found[name] === value);
}

/** A listed sandbox as the container of an instance or a machine; null for one that is neither. */
export function runtimeContainer(info: SandboxInfo): RuntimeContainer | null {
  const labels = info.metadata;
  if (labels?.machine_id === undefined) {
    return null;
  }
  return {
    sandboxId: info.id,
    hostId: labels.host_id ?? null,
    instanceId: labels.instance_id ?? null,
    machineId: labels.machine_id,
    creation: labels.creation ?? null,
    running: isRunning(info),
  };
}

export function isRunning(info: SandboxInfo): boolean {
  return info.status?.state === "Running";
}
