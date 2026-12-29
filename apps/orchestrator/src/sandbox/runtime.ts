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
  instanceId: string | null;
  machineId: string;
  creation: string | null;
  running: boolean;
};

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

/**
 * The pool a create in the machine's asks for: the machine's size, and never less than the pool its
 * unfinished containers were created in, so a machine made smaller takes its limit from none of them.
 */
export function poolHolding(machine: MachineSpec, containers: readonly SandboxInfo[]): SandboxPool {
  const sizes = containers.filter((info) => isRunning(info) || isStarting(info)).map(({ metadata: labels }) => ({
    cpu: Number(labels?.pool_cpu ?? 0),
    memoryMib: Number(labels?.pool_memory_mib ?? 0),
  }));
  return machinePool({
    ...machine,
    cpu: Math.max(machine.cpu, ...sizes.map((size) => size.cpu)),
    memoryMib: Math.max(machine.memoryMib, ...sizes.map((size) => size.memoryMib)),
  });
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
const POOL_LABELS: readonly string[] = ["machine_id", "pool_cpu", "pool_memory_mib"];

/**
 * Whether a container is the one `wanted` would create: every label the same, its creation aside.
 * One left in the pool of another machine is compared on everything else.
 */
export function runtimeFits(found: SandboxLabels | undefined, wanted: RuntimeLabels): boolean {
  if (found === undefined) {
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
    instanceId: labels.instance_id ?? null,
    machineId: labels.machine_id,
    creation: labels.creation ?? null,
    running: isRunning(info),
  };
}

/** Whether the server is still creating the container. */
export function isStarting(info: SandboxInfo): boolean {
  return info.status?.state === "Pending";
}

export function isRunning(info: SandboxInfo): boolean {
  return info.status?.state === "Running";
}
