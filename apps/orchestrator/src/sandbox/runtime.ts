import { createHash } from "node:crypto";
import type { AgentId, InstanceId } from "../lib/instance-ids.js";
import { machineSize, type MachineBox, type MachineRow } from "../machines/index.js";
import { daemonTokenFingerprint } from "./daemon-token.js";
import {
  SandboxError,
  type ExpectedLabels,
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

/** The `browser` label of a container whose agent has no browser. */
export const NO_BROWSER = "off";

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
  /** The language Chrome starts in; null for an agent without a browser. */
  browserLanguage: string | null;
};

/** Which container: the instance it runs, and the machine whose pool it is in. */
export type RuntimeKey = { instanceId: InstanceId; machineId: string };

/** An instance's running container, with the creation and the machine its labels name. */
export type StartedRuntime = { sandbox: SandboxHandle; creation: string; machineId: string };

/** A container a provider lists, in any state. One that names no instance serves a whole machine. */
export type RuntimeContainer = {
  sandboxId: string;
  /** The host the provider read it on, which is where it is removed. */
  hostId: string;
  /** The install that created it: the provider's own, or null for a container that names none. */
  installId: string | null;
  /** The generation of the worker that created it; null for one that names none. */
  workerGeneration: string | null;
  instanceId: string | null;
  machineId: string;
  creation: string | null;
  running: boolean;
};

/**
 * What came of removing a listed container: `removed` once it is gone, and `replaced` when another
 * container has its sandbox id by then, which was left alone.
 */
export type ContainerRemoval = "removed" | "replaced";

/** What a provider read of its containers. */
export type ContainerListing = {
  containers: RuntimeContainer[];
  /** The machines on a host it could not read now: what runs there is unknown. One whose host is gone for good is not among them. */
  unreadMachines: string[];
};

/** The host a provider that places every machine on one host names it by. */
export const LOCAL_HOST = "local";

/** Whose a container is to a provider: its own, another install's or worker's, or no install's. */
export type ContainerOwner = "own" | "foreign" | "unnamed";

/** The labels that tell a provider's containers from another's on one engine. */
export type OwnerLabels = { install_id: string; host_id: string; worker_generation?: string };

/**
 * Whose the container is to the provider that labels its own with `labels`. One that names no
 * install was created before containers named one; a host or worker it names must still match.
 */
export function containerOwner(info: SandboxInfo, labels: OwnerLabels): ContainerOwner {
  const found = info.metadata ?? {};
  const { install_id: install, host_id: host, worker_generation: generation } = found;
  const elsewhere = host !== undefined && host !== labels.host_id;
  const otherWorker = labels.worker_generation !== undefined && generation !== labels.worker_generation;
  if (elsewhere || otherWorker || (install !== undefined && install !== labels.install_id)) {
    return "foreign";
  }
  return install === undefined ? "unnamed" : "own";
}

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

function poolProcesses(memoryMib: number): number {
  return Math.max(POOL_MIN_PROCESSES, memoryMib * POOL_PROCESSES_PER_MIB);
}

/** How many characters of its install's fingerprint a pool's name ends with. */
const POOL_INSTALL_CHARACTERS = 16;

/**
 * The name of a machine's pool on the engine it shares with other installs: the machine's id, then
 * a fingerprint of the install's, since the two whole ids pass the 64 characters the server allows.
 * A copy of a database has the machines of the first under the same ids, and pools of its own.
 */
export function machinePoolName(installId: string, machineId: string): string {
  const install = createHash("sha256").update(installId).digest("hex").slice(0, POOL_INSTALL_CHARACTERS);
  return `${machineId}_${install}`;
}

/**
 * The pool an install's containers on a machine share, with the machine's size. Its process limit
 * follows its memory, which is what bounds how many processes it can run.
 */
export function machinePool(machine: MachineSpec, installId: string): SandboxPool {
  return {
    name: machinePoolName(installId, machine.id),
    cpu: machine.cpu,
    memoryMib: machine.memoryMib,
    maxProcesses: poolProcesses(machine.memoryMib),
  };
}

/**
 * What a create asks of `pool`: its size, and never less than the size `containers`, those in it,
 * were created under while they run or start. A start that read its machine before the machine was
 * made larger can create its container after one of the new size, whose limits it then leaves as
 * they are. This holds against every create that answered before `containers` were listed, and only
 * those: two creates in one pool are not under way together. A machine is made smaller with its pool
 * empty, so no container in it was created under more than the machine's size.
 */
export function poolHolding(pool: SandboxPool, containers: readonly SandboxInfo[]): SandboxPool {
  const sizes = containers.filter((info) => isRunning(info) || isStarting(info)).map(({ metadata: labels }) => ({
    cpu: Number(labels?.pool_cpu ?? 0),
    memoryMib: Number(labels?.pool_memory_mib ?? 0),
  }));
  const memoryMib = Math.max(pool.memoryMib, ...sizes.map((size) => size.memoryMib));
  return {
    name: pool.name,
    cpu: Math.max(pool.cpu, ...sizes.map((size) => size.cpu)),
    memoryMib,
    maxProcesses: poolProcesses(memoryMib),
  };
}

/** An image reference as a label value: references are too long, and hold characters labels refuse. */
export function imageFingerprint(image: string): string {
  return createHash("sha256").update(image).digest("hex").slice(0, 16);
}

/** What a container is created with besides its instance: the creation it belongs to, its image, its daemon's token, and what tells it from another provider's. */
export type RuntimeOrigin = { creation: string; image: string; token: string; owner: OwnerLabels };

/** The labels an instance's container carries. */
export type RuntimeLabels = OwnerLabels & {
  machine_id: string;
  instance_id: string;
  agent_id: string;
  org_id: string;
  cpu: string;
  memory: string;
  /** The pool it was created in. */
  pool: string;
  /** The size of the machine its pool was given. */
  pool_cpu: string;
  pool_memory_mib: string;
  /** Chrome's language, or `off`. */
  browser: string;
  creation: string;
  image: string;
  daemon_token: string;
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
    pool: machinePoolName(origin.owner.install_id, spec.machine.id),
    pool_cpu: String(spec.machine.cpu),
    pool_memory_mib: String(spec.machine.memoryMib),
    browser: spec.browserLanguage ?? NO_BROWSER,
    creation: origin.creation,
    image: imageFingerprint(origin.image),
    daemon_token: daemonTokenFingerprint(origin.token),
    ...origin.owner,
  };
}

export function runtimeResource(spec: Pick<RuntimeSpec, "cpu" | "memoryMib">): SandboxResource {
  return { cpu: String(spec.cpu), memory: `${spec.memoryMib}Mi` };
}

/** The labels that say which pool a container is in. */
const POOL_LABELS: readonly string[] = ["machine_id", "pool", "pool_cpu", "pool_memory_mib"];

/**
 * Whether a container is the one `wanted` would create: every label the same, and a creation of its own.
 * One left in the pool of another machine is compared on everything else, that pool being the one
 * the install gives that machine.
 */
export function runtimeFits(found: SandboxLabels | undefined, wanted: RuntimeLabels): boolean {
  if (found?.creation === undefined || found.machine_id === undefined) {
    return false;
  }
  if (found.pool !== machinePoolName(wanted.install_id, found.machine_id)) {
    return false;
  }
  const ignored = found.machine_id === wanted.machine_id ? ["creation"] : ["creation", ...POOL_LABELS];
  return Object.entries(wanted).every(([name, value]) => ignored.includes(name) || found[name] === value);
}

/** A sandbox listed on `hostId` as the container of an instance or a machine; null for one that is neither. */
export function runtimeContainer(info: SandboxInfo, hostId: string): RuntimeContainer | null {
  const labels = info.metadata;
  if (labels?.machine_id === undefined) {
    return null;
  }
  return {
    sandboxId: info.id,
    hostId,
    installId: labels.install_id ?? null,
    workerGeneration: labels.worker_generation ?? null,
    instanceId: labels.instance_id ?? null,
    machineId: labels.machine_id,
    creation: labels.creation ?? null,
    running: isRunning(info),
  };
}

/** What tells a listed container from one that took its sandbox id later: all of it but its state. */
const IDENTITY_FIELDS = ["sandboxId", "installId", "workerGeneration", "instanceId", "machineId", "creation"] as const;

/** Whether a sandbox is the container a provider listed, in whatever state it is now. */
export function isListedContainer(info: SandboxInfo, listed: RuntimeContainer): boolean {
  const found = runtimeContainer(info, listed.hostId);
  return found !== null && IDENTITY_FIELDS.every((field) => found[field] === listed[field]);
}

const IDENTITY_LABELS = ["install_id", "host_id", "worker_generation", "machine_id", "instance_id", "creation"] as const;

/** The labels that tell a container from any other that has or had its sandbox id, null for one it does not carry. */
export function identityLabels(labels: SandboxLabels = {}): ExpectedLabels {
  return Object.fromEntries(IDENTITY_LABELS.map((name) => [name, labels[name] ?? null]));
}

/** Whether the server is still creating the container. */
export function isStarting(info: SandboxInfo): boolean {
  return info.status?.state === "Pending";
}

export function isRunning(info: SandboxInfo): boolean {
  return info.status?.state === "Running";
}
