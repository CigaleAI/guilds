import { isDeepStrictEqual } from "node:util";
import type { RecordedRuntime, RuntimeRow } from "../../src/db/runtimes.js";
import type { HomeSizes } from "../../src/generation/home-sizes.js";
import type { InstanceId } from "../../src/lib/instance-ids.js";
import { LOCAL_HOST, type ContainerListing, type ContainerRemoval, type RuntimeContainer, type RuntimeKey, type RuntimeSpec, type StartedRuntime } from "../../src/sandbox/runtime.js";
import type { SandboxHandle } from "../../src/sandbox/sdk.js";

/**
 * The containers of a sandbox provider that runs nothing: one per instance, as the provider's
 * contract has it, what a test looks up of them, and the ones that went.
 */
export abstract class FakeContainers {
  /** Every container, in any state. */
  containers: RuntimeContainer[] = [];
  /** The machines whose host the provider cannot read. */
  unreadMachines: string[] = [];
  /** Instances whose container the listing of every container leaves out, as one a removal moved between two pages. */
  missed: string[] = [];
  /** How many times every container was listed. */
  listings = 0;
  /** What each start that did not use the recorded container again asked for, in order. */
  created: RuntimeSpec[] = [];
  /** Instances whose container went, in order. */
  destroyed: string[] = [];

  /** What each container was created from; a container a test leaves has none. */
  private readonly specs = new Map<string, RuntimeSpec>();

  protected abstract handle(instanceId: string): SandboxHandle;

  /** The instances whose container runs. */
  get running(): string[] {
    return this.containers.flatMap((item) => (item.running && item.instanceId !== null ? [item.instanceId] : []));
  }

  /** A container of the instance, running unless said otherwise, that no start of this process made. */
  leave(instanceId: string | null, container: Partial<RuntimeContainer> = {}): RuntimeContainer {
    const left: RuntimeContainer = {
      sandboxId: instanceId ?? `sbx_${this.containers.length}`, hostId: LOCAL_HOST, installId: "install_1", workerGeneration: null, instanceId, machineId: "mach_1", creation: "rt_left", running: true, ...container,
    };
    this.containers.push(left);
    return left;
  }

  /** The instance's running container when it is the one `spec` would create, the pool of a machine it left aside. */
  private fitting(spec: RuntimeSpec): RuntimeContainer | undefined {
    const made = this.specs.get(spec.instanceId);
    const { machine, ...own } = spec;
    return this.containers.find((item) => {
      const sameMachine = item.machineId === machine.id;
      const { machine: pool, ...rest } = made ?? { machine, ...own };
      return item.instanceId === spec.instanceId && item.running && isDeepStrictEqual(rest, own)
        && (made === undefined ? sameMachine : !sameMachine || isDeepStrictEqual(pool, machine));
    });
  }

  async fits(spec: RuntimeSpec): Promise<boolean> {
    return this.fitting(spec) !== undefined;
  }

  async ensure(spec: RuntimeSpec, creation: string): Promise<StartedRuntime> {
    this.created.push(spec);
    const held = this.fitting(spec);
    if (held) {
      return { sandbox: this.handle(spec.instanceId), creation: held.creation ?? creation, machineId: held.machineId };
    }
    if (this.containers.some((item) => item.instanceId === spec.instanceId)) {
      await this.destroy({ instanceId: spec.instanceId, machineId: spec.machine.id });
    }
    this.leave(spec.instanceId, { creation, machineId: spec.machine.id });
    this.specs.set(spec.instanceId, spec);
    return { sandbox: this.handle(spec.instanceId), creation, machineId: spec.machine.id };
  }

  async connectRunning({ instanceId }: RuntimeKey): Promise<StartedRuntime | null> {
    const held = this.containers.find((item) => item.instanceId === instanceId && item.running);
    return held === undefined || held.creation === null
      ? null
      : { sandbox: this.handle(instanceId), creation: held.creation, machineId: held.machineId };
  }

  async destroy({ instanceId }: RuntimeKey): Promise<void> {
    if (this.containers.some((item) => item.instanceId === instanceId)) {
      this.destroyed.push(instanceId);
    }
    this.containers = this.containers.filter((item) => item.instanceId !== instanceId);
  }

  async listContainers(): Promise<ContainerListing> {
    this.listings += 1;
    const containers = this.containers.filter((item) =>
      !this.unreadMachines.includes(item.machineId) && !this.missed.includes(item.instanceId ?? ""));
    return { containers, unreadMachines: this.unreadMachines };
  }

  async listInstanceContainers({ instanceId }: RuntimeKey): Promise<RuntimeContainer[]> {
    return this.containers.filter((item) => item.instanceId === instanceId);
  }

  async removeContainer({ sandboxId, creation }: RuntimeContainer): Promise<ContainerRemoval> {
    if (this.containers.some((item) => item.sandboxId === sandboxId && item.creation !== creation)) {
      return "replaced";
    }
    if (this.containers.some((item) => item.sandboxId === sandboxId)) {
      this.destroyed.push(sandboxId);
    }
    this.containers = this.containers.filter((item) => item.sandboxId !== sandboxId);
    return "removed";
  }
}

/** The rows of the instances' containers, kept in memory as the database keeps them. */
export class FakeRuntimeRows {
  runtimes = new Map<string, RuntimeRow>();
  /** The machines of this install. */
  machineIds = ["mach_1", "mach_2"];

  async listMachineIds(): Promise<string[]> {
    return this.machineIds;
  }

  async getRuntime(instanceId: InstanceId): Promise<RuntimeRow | null> {
    return this.runtimes.get(instanceId) ?? null;
  }

  async listRuntimes(): Promise<RuntimeRow[]> {
    return [...this.runtimes.values()];
  }

  async saveRuntime(runtime: RecordedRuntime): Promise<void> {
    const { instance_id, machine_id, state, creation } = runtime;
    const kept = this.runtimes.get(instance_id);
    const { memory_kills, retired } = kept?.creation === creation ? kept : { memory_kills: 0, retired: false };
    this.runtimes.set(instance_id, { instance_id, machine_id, state, creation, memory_kills, retired, agent_id: this.agentOf(instance_id) });
  }

  async recordMemoryKills(container: Pick<RuntimeRow, "instance_id" | "creation">, kills: number): Promise<string | null> {
    const row = this.runtimes.get(container.instance_id);
    if (row?.creation !== container.creation || row.state !== "running" || row.memory_kills >= kills) {
      return null;
    }
    this.runtimes.set(row.instance_id, { ...row, memory_kills: kills, retired: true });
    return "default";
  }

  async retireRuntime(instanceId: InstanceId): Promise<void> {
    const row = this.runtimes.get(instanceId);
    if (row !== undefined) {
      this.runtimes.set(instanceId, { ...row, retired: true });
    }
  }

  async deleteRuntime(instanceId: InstanceId): Promise<void> {
    this.runtimes.delete(instanceId);
  }

  /** The agent an instance works for: the primary's own id, unless a test says otherwise. */
  agentOf(instanceId: string): string {
    return instanceId;
  }
}

/** Homes no measure is stored of. */
export const QUIET_HOMES: Pick<HomeSizes, "measure"> = { measure: async () => 0 };
