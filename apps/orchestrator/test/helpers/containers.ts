import type { RecordedRuntime, RuntimeRow } from "../../src/db/runtimes.js";
import type { InstanceId } from "../../src/lib/instance-ids.js";
import type { RuntimeContainer, RuntimeKey, RuntimeSpec } from "../../src/sandbox/runtime.js";
import type { SandboxHandle } from "../../src/sandbox/sdk.js";

/**
 * The containers of a sandbox provider that runs nothing: one per instance, as the provider's
 * contract has it, what a test looks up of them, and the ones that went.
 */
export abstract class FakeContainers {
  /** Every container, in any state. */
  containers: RuntimeContainer[] = [];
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
      sandboxId: instanceId ?? `sbx_${this.containers.length}`, hostId: null, instanceId, machineId: "mach_1", creation: "rt_left", running: true, ...container,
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

  async listContainers(): Promise<RuntimeContainer[]> {
    return [...this.containers];
  }

  async removeContainer({ sandboxId }: RuntimeContainer): Promise<void> {
    this.containers = this.containers.filter((item) => item.sandboxId !== sandboxId);
    this.destroyed.push(sandboxId);
  }
}

/** The rows of the instances' containers, kept in memory as the database keeps them. */
export class FakeRuntimeRows {
  runtimes = new Map<string, RuntimeRow>();

  async getRuntime(instanceId: InstanceId): Promise<RuntimeRow | null> {
    return this.runtimes.get(instanceId) ?? null;
  }

  async listRuntimes(): Promise<RuntimeRow[]> {
    return [...this.runtimes.values()];
  }

  async saveRuntime(runtime: RecordedRuntime): Promise<void> {
    const { instance_id, machine_id, state, creation } = runtime;
    const kept = this.runtimes.get(instance_id);
    const memory_kills = kept?.creation === creation ? kept.memory_kills : 0;
    this.runtimes.set(instance_id, { instance_id, machine_id, state, creation, memory_kills, agent_id: this.agentOf(instance_id) });
  }

  async recordMemoryKills(container: Pick<RuntimeRow, "instance_id" | "creation">, kills: number): Promise<string | null> {
    const row = this.runtimes.get(container.instance_id);
    if (row?.creation !== container.creation || row.memory_kills >= kills) {
      return null;
    }
    this.runtimes.set(row.instance_id, { ...row, memory_kills: kills });
    return "default";
  }

  async deleteRuntime(instanceId: InstanceId): Promise<void> {
    this.runtimes.delete(instanceId);
  }

  /** The agent an instance works for: the primary's own id, unless a test says otherwise. */
  agentOf(instanceId: string): string {
    return instanceId;
  }
}
