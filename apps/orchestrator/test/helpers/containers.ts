import type { RuntimeRow } from "../../src/db/runtimes.js";
import type { InstanceId } from "../../src/lib/instance-ids.js";
import { LOCAL_HOST, type ContainerListing, type RuntimeContainer, type RuntimeKey, type RuntimeSpec } from "../../src/sandbox/runtime.js";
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
  /** What each start asked for, in order, a container kept included. */
  created: RuntimeSpec[] = [];
  /** Instances whose container went, in order. */
  destroyed: string[] = [];

  protected abstract handle(instanceId: string): SandboxHandle;

  /** The instances whose container runs. */
  get running(): string[] {
    return this.containers.flatMap((item) => (item.running && item.instanceId !== null ? [item.instanceId] : []));
  }

  /** A container of the instance, running unless said otherwise, that no start of this process made. */
  leave(instanceId: string | null, container: Partial<RuntimeContainer> = {}): RuntimeContainer {
    const left: RuntimeContainer = {
      sandboxId: instanceId ?? `sbx_${this.containers.length}`, hostId: LOCAL_HOST, installId: "install_1", instanceId, machineId: "mach_1", creation: "rt_left", running: true, ...container,
    };
    this.containers.push(left);
    return left;
  }

  async ensure(spec: RuntimeSpec, creation: string): Promise<{ sandbox: SandboxHandle; creation: string }> {
    this.created.push(spec);
    const held = this.containers.find((item) => item.instanceId === spec.instanceId && item.running && item.machineId === spec.machine.id);
    if (held) {
      return { sandbox: this.handle(spec.instanceId), creation: held.creation ?? creation };
    }
    this.containers = this.containers.filter((item) => item.instanceId !== spec.instanceId);
    this.leave(spec.instanceId, { creation, machineId: spec.machine.id });
    return { sandbox: this.handle(spec.instanceId), creation };
  }

  async connectRunning({ instanceId }: RuntimeKey): Promise<SandboxHandle | null> {
    return this.running.includes(instanceId) ? this.handle(instanceId) : null;
  }

  async destroy({ instanceId }: RuntimeKey): Promise<void> {
    if (this.containers.some((item) => item.instanceId === instanceId)) {
      this.destroyed.push(instanceId);
    }
    this.containers = this.containers.filter((item) => item.instanceId !== instanceId);
  }

  async listContainers(): Promise<ContainerListing> {
    const containers = this.containers.filter((item) => !this.unreadMachines.includes(item.machineId));
    return { containers, unreadMachines: this.unreadMachines };
  }

  async removeContainer({ sandboxId }: RuntimeContainer): Promise<void> {
    this.containers = this.containers.filter((item) => item.sandboxId !== sandboxId);
    this.destroyed.push(sandboxId);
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

  async saveRuntime(runtime: Omit<RuntimeRow, "agent_id">): Promise<void> {
    const { instance_id, machine_id, state, creation } = runtime;
    this.runtimes.set(instance_id, { instance_id, machine_id, state, creation, agent_id: this.agentOf(instance_id) });
  }

  async deleteRuntime(instanceId: InstanceId): Promise<void> {
    this.runtimes.delete(instanceId);
  }

  /** The agent an instance works for: the primary's own id, unless a test says otherwise. */
  agentOf(instanceId: string): string {
    return instanceId;
  }
}
