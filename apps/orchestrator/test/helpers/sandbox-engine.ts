import path from "node:path";
import { asAgentId, asInstanceId } from "../../src/lib/instance-ids.js";
import { RunSandboxes, type SandboxHostSettings } from "../../src/sandbox/index.js";
import type { MachineSpec, RuntimeSpec } from "../../src/sandbox/runtime.js";
import { wrapOpenSandbox, type SandboxFilter, type SandboxLabels } from "../../src/sandbox/sdk.js";
import { memoryReport } from "./container-memory.js";
import { tempDir } from "./env.js";

export const STANDARD: MachineSpec = { id: "mach_1", orgId: "org_1", box: "standard", cpu: 1, memoryMib: 2048 };
export const ENGINE_IMAGE = "agent-runtime:0.4";
export const ENGINE_INSTALL = "install_1";

/** The instance `instanceId` of agent a_1 on a machine, with that machine's whole size as its ceiling. */
export function runtimeOf(instanceId: string, machine: MachineSpec = STANDARD): RuntimeSpec {
  return {
    agentId: asAgentId("a_1"),
    instanceId: asInstanceId(instanceId),
    machine,
    homeMachineId: machine.id,
    cpu: machine.cpu,
    memoryMib: machine.memoryMib,
    browserLanguage: null,
  };
}

/** What a container was created with, as the SDK sends it. */
export type EngineCreate = {
  image: string;
  env: Record<string, string>;
  metadata: SandboxLabels;
  resource: { cpu: string; memory: string };
  volumes: Array<{ name: string; host: { path: string }; mountPath: string; readOnly: boolean }>;
  entrypoint: string[];
  extensions: Record<string, string>;
};

/** A container, with how many of its processes were ended for memory, and how often at its own ceiling; none when left out. */
type EngineContainer = { id: string; state: string; metadata: SandboxLabels; kills?: number; ceilingHits?: number };

/** The options of a command that a test reads. */
type EngineCommandOptions = { envs?: Record<string, string> };

/** An error the server's refusal reads as through the SDK. */
function refusal(code: string, message: string): Error {
  return Object.assign(new Error(message), { error: { code, message } });
}

/**
 * An OpenSandbox server whose containers are records: at most one per sandbox id, as the server
 * refuses a second with a 409, listed in every state, the newest first and twenty to a page unless
 * asked otherwise. A `Pending` one runs once it was listed.
 */
export class SandboxEngine {
  containers: EngineContainer[] = [];
  created: EngineCreate[] = [];
  /** Each kill asked for, in order, done or not. */
  killing: string[] = [];
  killed: string[] = [];
  connected: string[] = [];
  /** Containers a kill leaves in place. */
  stuck = new Set<string>();
  /** Containers not listed the first time they would be, as one another caller is creating. */
  unlisted = new Set<string>();
  /** Called once a page was made of the containers the filter names, before the next one is asked for. */
  paged: (filter: SandboxFilter) => void = () => undefined;
  /** What every kill waits for before it is done. */
  killGate: Promise<void> | null = null;
  /** Called as a kill is asked for, before it waits. */
  killAsked: () => void = () => undefined;
  /** Called as a connection to a container is made. */
  connecting: (id: string) => void = () => undefined;
  /** What each create waits for as it is asked, before the server acts on it. */
  creating: (id: string) => Promise<void> = async () => undefined;
  /** What the server refuses every create with, when it does. */
  createRefusal: Error | null = null;
  /** What a container answers a command with, and the environment it is run in. */
  run: (command: string, options: EngineCommandOptions | undefined, id: string) => Promise<unknown> = async () => ({ exitCode: 0, logs: { stdout: [] } });

  readonly sdk = wrapOpenSandbox({
    SandboxManager: {
      create: ({ connectionConfig }) => ({
        listSandboxInfos: async (filter: SandboxFilter) => this.page(filter),
        killSandbox: async (id: string) => {
          this.killing.push(id);
          this.killAsked();
          await this.killGate;
          this.refuseOtherLabels(id, connectionConfig.headers?.["X-Sandbox-If-Labels"]);
          this.kill(id);
        },
      }),
    },
    Sandbox: {
      create: async (options: unknown) => this.create(options as EngineCreate),
      connect: async ({ sandboxId }) => {
        this.connected.push(sandboxId);
        this.connecting(sandboxId);
        return this.handle(sandboxId);
      },
    },
  });

  /** A started provider on this server, holding nothing of an earlier one. */
  async provider(settings: Partial<SandboxHostSettings> = {}): Promise<RunSandboxes> {
    const sandboxes = new RunSandboxes(
      { url: "http://opensandbox:8080", apiKey: "test", image: ENGINE_IMAGE, workspaceRoot: tempDir("guilds-engine-"), installId: ENGINE_INSTALL, ...settings },
      { sdk: this.sdk, sleep: async () => undefined },
    );
    await sandboxes.start();
    return sandboxes;
  }

  /** The refusal of a create whose pool the server could not put in place. */
  refusePools(reason: string): void {
    this.createRefusal = refusal("DOCKER::RESOURCE_POOL_FAILED", reason);
  }

  /** Ends a process in the container because it, or its pool, reached its limit. */
  endProcess(id: string, limit: "ceiling" | "pool"): void {
    for (const container of this.containers.filter((item) => item.id === id)) {
      container.kills = (container.kills ?? 0) + 1;
      container.ceilingHits = (container.ceilingHits ?? 0) + (limit === "ceiling" ? 1 : 0);
    }
  }

  private handle(id: string) {
    return { id, commands: { run: async (command: string, options?: EngineCommandOptions) => (command.includes("memory.events") ? this.memoryOf(id) : this.run(command, options, id)) } };
  }

  /** What the container's cgroup says: a ceiling of 2 GiB, of which it held at most 1 GiB. */
  private memoryOf(id: string) {
    const container = this.containers.find((item) => item.id === id);
    return memoryReport({ kills: container?.kills ?? 0, ceilingHits: container?.ceilingHits ?? 0, ceilingMib: 2048, peakMib: 1024 });
  }

  private async create(options: EngineCreate) {
    const id = options.extensions["opensandbox.extensions.sandbox-id"] ?? "";
    await this.creating(id);
    if (this.createRefusal !== null) {
      throw this.createRefusal;
    }
    if (this.containers.some((container) => container.id === id)) {
      throw refusal("DOCKER::SANDBOX_ALREADY_EXISTS", `sandbox ${id} already exists`);
    }
    this.created.push(options);
    this.containers.push({ id, state: "Running", metadata: options.metadata });
    return this.handle(id);
  }

  /** Refuses a kill that names labels, as JSON, the container does not carry as the kill is done. */
  private refuseOtherLabels(id: string, wanted: string | undefined): void {
    const labels = this.containers.find((container) => container.id === id)?.metadata ?? {};
    const expected = Object.entries(JSON.parse(wanted ?? "{}") as Record<string, string | null>);
    if (expected.some(([name, value]) => (labels[name] ?? null) !== value)) {
      throw refusal("DOCKER::SANDBOX_LABELS_DIFFER", `sandbox ${id} is not the container the request names`);
    }
  }

  /** Another provider's container takes the place of the one `id` names, as after a stop and a start elsewhere. */
  replace(id: string, labels: SandboxLabels): void {
    this.containers = this.containers.map((container) =>
      container.id === id ? { ...container, metadata: { ...container.metadata, ...labels } } : container);
  }

  private kill(id: string): void {
    this.killed.push(id);
    if (!this.stuck.has(id)) {
      this.containers = this.containers.filter((container) => container.id !== id);
    }
  }

  private page(filter: SandboxFilter) {
    const { metadata = {}, states, page = 1, pageSize = 20 } = filter;
    const matching = this.containers.toReversed().filter((container) =>
      !this.unlisted.delete(container.id) && (states === undefined || states.includes(container.state))
      && Object.entries(metadata).every(([name, value]) => container.metadata[name] === value));
    const listed = matching.slice((page - 1) * pageSize, page * pageSize);
    const items = listed.map(({ id, state, metadata: labels }) => ({ id, status: { state }, metadata: labels }));
    for (const container of listed.filter(({ state }) => state === "Pending")) {
      container.state = "Running";
    }
    this.paged(filter);
    return {
      items,
      pagination: { page, pageSize, totalItems: matching.length, hasNextPage: page * pageSize < matching.length },
    };
  }
}

/** Where an instance's home is, under a provider's root. */
export function homeOf(sandboxes: RunSandboxes, machineId: string, instanceId: string): string {
  return path.join(sandboxes.workspaceRoot, machineId, instanceId);
}
