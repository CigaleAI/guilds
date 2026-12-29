import { asAgentId, primaryInstanceId } from "../../src/lib/instance-ids.js";
import { RunSandboxes, type AgentSeat } from "../../src/sandbox/index.js";
import { machinePoolName, type MachineSpec, type RuntimeSpec } from "../../src/sandbox/runtime.js";
import type { SandboxHandle } from "../../src/sandbox/sdk.js";
import { gated, run, runOnDockerHost, startOpenSandboxServer, type OpenSandboxServer } from "./opensandbox-server.js";

/** The runtime image the contract tests start instances from. */
export const RUNTIME_IMAGE = process.env.CONTRACT_RUNTIME_IMAGE ?? "agent-runtime:0.4";
export const runtimeImageMissing =
  gated || (run("docker", ["image", "inspect", RUNTIME_IMAGE], false).status !== 0 ? `build ${RUNTIME_IMAGE} first (make runtime-image)` : false);

/** A code machine of this test process's own. */
export function contractMachine(name: string): MachineSpec {
  return { id: `mach_${name}_${process.pid}`, orgId: "org_contract", box: "code", cpu: 2, memoryMib: 4096 };
}

/** The seat of an agent's primary instance on `machine`. */
export function contractSeat(agentId: string, machine: MachineSpec): AgentSeat {
  return { agentId: asAgentId(agentId), instanceId: primaryInstanceId(agentId), machineId: machine.id, browserLanguage: "en-US" };
}

/** The container of `seat` on `machine`, its home stored there and the machine's whole size as its ceiling. */
export function contractSpec(seat: AgentSeat, machine: MachineSpec): RuntimeSpec {
  const { agentId, instanceId } = seat;
  return { agentId, instanceId, machine, homeMachineId: machine.id, cpu: machine.cpu, memoryMib: machine.memoryMib, browserLanguage: seat.browserLanguage };
}

const CONTRACT_INSTALL = `install_contract_${process.pid}`;

/** Instances run from the runtime image by an OpenSandbox server of the test's own. */
export class ContractRuntimes {
  private constructor(
    readonly server: OpenSandboxServer,
    readonly sandboxes: RunSandboxes,
    readonly machine: MachineSpec,
  ) {}

  static async start(machine: MachineSpec): Promise<ContractRuntimes> {
    const server = await startOpenSandboxServer();
    const { url, apiKey, workspaceRoot } = server;
    const sandboxes = new RunSandboxes({ url, apiKey, image: RUNTIME_IMAGE, workspaceRoot, installId: CONTRACT_INSTALL });
    await sandboxes.start();
    return new ContractRuntimes(server, sandboxes, machine);
  }

  /** The pool of the machine's containers. */
  get poolName(): string {
    return machinePoolName(CONTRACT_INSTALL, this.machine.id);
  }

  /** The running container of `seat`. */
  async ensure(seat: AgentSeat): Promise<SandboxHandle> {
    return (await this.sandboxes.ensure(contractSpec(seat, this.machine), "contract")).sandbox;
  }

  /** Removes the containers of `seats`, the server, and the machine's pool. */
  async stop(seats: readonly AgentSeat[]): Promise<void> {
    run("docker", ["rm", "--force", ...seats.map((seat) => containerName(seat.instanceId))], false);
    await this.sandboxes.close();
    await this.server.stop();
    removePool(this.poolName);
  }
}

/** The name the server gives a sandbox's container. */
export function containerName(sandboxId: string): string {
  return `sandbox-${sandboxId}`;
}

/** Removes a pool's cgroup from the engine's host, once no container is in it. */
export function removePool(name: string): void {
  runOnDockerHost(poolCgroup(name).systemd
    ? `nsenter -t 1 -m systemctl stop ${poolCgroup(name).cgroup} || true`
    : `rmdir /sys/fs/cgroup/${poolCgroup(name).cgroup} || true`);
}

/** The cgroup of the pool `name` on the engine's host, and whether systemd manages it. */
export function poolCgroup(name: string): { cgroup: string; systemd: boolean } {
  const systemd = run("docker", ["info", "--format", "{{.CgroupDriver}}"]).stdout.trim() === "systemd";
  return { cgroup: `opensandbox_${name}${systemd ? ".slice" : ""}`, systemd };
}
