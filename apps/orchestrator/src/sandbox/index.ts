import { type AgentId, type InstanceId } from "../lib/instance-ids.js";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { HARNESS_LIST, isHarness } from "../coding/harnesses.js";
import type { Harness } from "../db/schema/index.js";
import { agentHome } from "../lib/agent-file.js";
import { writeLog } from "../observability/log.js";
import {
  agentDirectory,
  machineDirectory,
  machineSize,
  slotPorts,
  type MachineBox,
  type MachineRow,
  type SlotPorts,
} from "../machines/index.js";
import type { AgentScript } from "../scripts/catalog.js";
import { SCRIPTS_DIR } from "../scripts/validation.js";
import { materialiseScripts } from "../scripts/materialise.js";
import type { RunScriptSnapshot } from "../db/schema/index.js";
import { DAEMON_TOKEN_ENV, DAEMON_TOKEN_HEADER, daemonToken, daemonTokenFingerprint } from "./daemon-token.js";
import {
  commandOptions,
  createdAtOf,
  endpointHeaders,
  exitCodeOf,
  killSandbox,
  listSandboxes,
  openSandboxSdk,
  SandboxError,
  stdoutOf,
  type CommandResult,
  type ConnectionConfig,
  type OpenSandboxModule,
  type SandboxCommands,
  type SandboxEndpoint,
  type SandboxHandle,
  type SandboxInfo,
  type SandboxLabels,
  type SandboxManagerHandle,
  type SandboxResource,
} from "./sdk.js";

export const BROWSER_PROFILE = ".browser";
export const BROWSER_START = "/usr/local/bin/agent-browser-start";
export const AGENT_STOP = "/usr/local/bin/agent-stop";
/** How long a stop may take: `agent-stop` waits up to 60 seconds for the instance's locks, then kills for a few more. */
export const AGENT_STOP_SECONDS = 75;
export const BROWSER_READY_SECONDS = 60;
export const CLI_ENTRYPOINT = "/usr/local/bin/agent-cli-start";
export const CLI_START_SECONDS = 20;
/** Where the machine's directory is mounted: every agent's home is a folder in it. */
export const MACHINE_MOUNT = "/home";
/** The in-container directory of an agent's runtime files: git tokens, process ids, logs. */
export const AGENT_RUN_ROOT = "/run/guilds";

/** What `agent-stop` stops: an instance's browser, or every process it has with its runtime files. */
export type StopMode = "browser" | "purge";

/**
 * What a stop that went through proved: `verified` when the runtime printed that no process
 * carrying the instance's home survives, `unverified` when a runtime too old to check said nothing.
 */
export type StopProof = "verified" | "unverified";

/** Whether the stop's last line of output is the runtime's proof, `verified <mode> <instance id>`. */
export function stopProof(result: CommandResult, mode: StopMode, instanceId: InstanceId): StopProof {
  const lastLine = stdoutOf(result).split("\n").at(-1)?.trim();
  return lastLine === `verified ${mode} ${instanceId}` ? "verified" : "unverified";
}
const CLI_TOKEN_RE = /^[0-9a-f]{48}$/;
const HOST_HOME_RE = /guilds\.run|chrome-error:\/\//i;

function blankNavigate(cdpPort: number): string {
  const spec = { op: "navigate", url: "about:blank", cdp_port: cdpPort };
  return `python3 /usr/local/bin/guilds-browser ${Buffer.from(JSON.stringify(spec)).toString("base64")}`;
}

/** A page Chrome's DevTools lists: its address and its title. */
const DevtoolsPage = Type.Object({ url: Type.Optional(Type.String()), title: Type.Optional(Type.String()) });

/** Whether DevTools lists a page on the host's home or Chrome's error page; a list that is not JSON is searched as text. */
export function browserNeedsBlankReset(pagesJson: string): boolean {
  let pages: unknown;
  try {
    pages = JSON.parse(pagesJson);
  } catch {
    return HOST_HOME_RE.test(pagesJson);
  }
  const listed: unknown[] = Array.isArray(pages) ? pages : [pages];
  return listed.some(
    (page) =>
      Value.Check(DevtoolsPage, page)
      && (HOST_HOME_RE.test(page.url ?? "") || HOST_HOME_RE.test(page.title ?? "")),
  );
}

/** An instance's runtime files in its machine: `/run/guilds/<instance id>`. */
export function agentRunDir(instanceId: InstanceId): string {
  return `${AGENT_RUN_ROOT}/${instanceId}`;
}

/** The agent's home with its scripts directory. */
export function prepareWorkspace(workspaceRoot: string, machineId: string, instanceId: InstanceId): string {
  const workspace = agentDirectory(workspaceRoot, machineId, instanceId);
  mkdirSync(path.join(workspace, SCRIPTS_DIR), { recursive: true });
  return workspace;
}

/** The home of an agent with a browser: its scripts directory and its browser profile. */
export function prepareBrowserWorkspace(workspaceRoot: string, machineId: string, instanceId: InstanceId): string {
  const workspace = prepareWorkspace(workspaceRoot, machineId, instanceId);
  mkdirSync(path.join(workspace, BROWSER_PROFILE), { recursive: true });
  return workspace;
}

/** A script the agent saved during its run, by its name and source. */
export type LiveScript = Pick<AgentScript, "name" | "source">;

export async function applyRunScripts(
  sandbox: SandboxHandle,
  home: string,
  snapshot: RunScriptSnapshot[] = [],
  liveExtra: LiveScript[] = [],
): Promise<void> {
  const files = sandbox.files;
  if (!files) {
    return;
  }
  await materialiseScripts(files, home, snapshot, liveExtra);
}

/** The machine a container runs: its id, organisation, tier, and size. */
export type MachineSpec = {
  id: string;
  orgId: string;
  box: MachineBox;
  cpu: number;
  memoryMib: number;
};

/** A machine row as the container it runs. */
export function machineSpec(machine: Pick<MachineRow, "id" | "org_id" | "box" | "cpu" | "memory_mib">): MachineSpec {
  const size = machineSize(machine);
  return { id: machine.id, orgId: machine.org_id, box: machine.box, cpu: size.cpu, memoryMib: size.memory_mib };
}

/**
 * An instance's seat on its machine: the agent it works for, the instance whose home, runtime
 * folder, and processes it reaches, its slot, which sets its display and ports, and Chrome's language.
 */
export type AgentSeat = {
  agentId: AgentId;
  instanceId: InstanceId;
  machineId: string;
  slot: number;
  browserLanguage: string;
};

/** The ports a seat's slot sets. */
export function seatPorts(seat: AgentSeat): SlotPorts {
  return slotPorts(seat.slot);
}

/**
 * The environment every command run for an agent carries, without its secrets: its home as
 * `HOME`, and its port block.
 */
export type SeatEnvironment = {
  HOME: string;
  GUILDS_AGENT_HOME: string;
  PORT: string;
  GUILDS_PORTS: string;
};

export function seatEnvironment(seat: AgentSeat): SeatEnvironment {
  const home = agentHome(seat.instanceId);
  const ports = slotPorts(seat.slot);
  return {
    HOME: home,
    GUILDS_AGENT_HOME: home,
    PORT: String(ports.portsFrom),
    GUILDS_PORTS: `${ports.portsFrom}-${ports.portsTo}`,
  };
}

/**
 * The machine's sandbox as one agent sees it: every command runs in the agent's home, with the
 * agent's environment under whatever the call adds. Files and interrupts are the machine's.
 */
export function agentSandbox(sandbox: SandboxHandle, home: string, envs: Record<string, string>): SandboxHandle {
  const commands: SandboxCommands = {
    run: async (command, opts, handlers) => {
      const options = commandOptions(opts);
      const merged = {
        ...options,
        workingDirectory: options.workingDirectory ?? home,
        envs: { ...envs, ...options.envs },
      };
      return sandbox.commands.run(command, merged, handlers);
    },
  };
  if (sandbox.commands.interrupt) {
    commands.interrupt = sandbox.commands.interrupt.bind(sandbox.commands);
  }
  if (sandbox.commands.getCommandStatus) {
    commands.getCommandStatus = sandbox.commands.getCommandStatus.bind(sandbox.commands);
  }
  const view: SandboxHandle = { id: sandbox.id, commands };
  if (sandbox.control) view.control = sandbox.control;
  if (sandbox.files) {
    view.files = sandbox.files;
  }
  return view;
}

export function connectionConfig(url: string, apiKey: string): ConnectionConfig {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SandboxError("OPENSANDBOX_URL must include a host");
  }
  if (!parsed.host) {
    throw new SandboxError("OPENSANDBOX_URL must include a host");
  }
  return {
    domain: parsed.host,
    protocol: parsed.protocol.replace(/:$/, "") || "http",
    apiKey,
    requestTimeoutSeconds: 180,
    useServerProxy: true,
    disableMetrics: true,
  };
}

export function splitRunning(infos: SandboxInfo[]): [SandboxInfo | null, SandboxInfo[]] {
  if (!infos.length) {
    return [null, []];
  }
  const ordered = [...infos].sort((left, right) => createdAtOf(left) - createdAtOf(right));
  return [ordered[0] ?? null, ordered.slice(1)];
}

/** An image reference as a label value: references are too long, and hold characters labels refuse. */
export function imageFingerprint(image: string): string {
  return createHash("sha256").update(image).digest("hex").slice(0, 16);
}

/** Where a machine's container comes from: the host that created it, the image it runs, and its command daemon's token. */
export type ContainerOrigin = { hostId?: string | undefined; image?: string; token?: string };

/**
 * The labels a machine's container carries: its machine, tier, and size, the host that created it,
 * and the fingerprints of its image and of its command daemon's token.
 */
export type MachineLabels = {
  machine_id: string;
  kind: MachineBox;
  cpu: string;
  memory: string;
  host_id?: string;
  image?: string;
  daemon_token?: string;
};

export function machineMetadata(machine: MachineSpec, origin: ContainerOrigin = {}): MachineLabels {
  const resource = machineResource(machine);
  const metadata: MachineLabels = {
    machine_id: machine.id,
    kind: machine.box,
    cpu: resource.cpu,
    memory: resource.memory,
  };
  if (origin.hostId) {
    metadata.host_id = origin.hostId;
  }
  if (origin.image) {
    metadata.image = imageFingerprint(origin.image);
  }
  if (origin.token) {
    metadata.daemon_token = daemonTokenFingerprint(origin.token);
  }
  return metadata;
}

export function machineResource(machine: Pick<MachineSpec, "cpu" | "memoryMib">): SandboxResource {
  return { cpu: String(machine.cpu), memory: `${machine.memoryMib}Mi` };
}

/**
 * Whether a running container is the one this machine would create: the same tier and size, and
 * with `image`, the same image, since the helpers the tools call are part of it, and with `token`,
 * a command daemon that requires that token.
 */
export function machineMatches(
  metadata: SandboxLabels | undefined,
  machine: MachineSpec,
  image?: string,
  token?: string,
): boolean {
  if (metadata === undefined) {
    return false;
  }
  if (image !== undefined && metadata.image !== imageFingerprint(image)) {
    return false;
  }
  if (token !== undefined && metadata.daemon_token !== daemonTokenFingerprint(token)) {
    return false;
  }
  const resource = machineResource(machine);
  return metadata.kind === machine.box && metadata.cpu === resource.cpu && metadata.memory === resource.memory;
}

export function endpointUrl(endpoint: Pick<SandboxEndpoint, "endpoint">, protocol = "http"): string {
  let raw = endpoint.endpoint.trim();
  if (!raw.includes("://")) {
    raw = `${protocol}://${raw}`;
  }
  return raw.replace(/\/+$/, "");
}

export function requestHeaders(endpoint: SandboxEndpoint, config: ConnectionConfig): Record<string, string> {
  return endpointHeaders(endpoint, config);
}

/** The command's result; null when the sandbox could not run it. */
async function runOrNull(sandbox: SandboxHandle, command: string, timeoutSeconds: number): Promise<CommandResult | null> {
  try {
    return await sandbox.commands.run(command, { timeoutSeconds });
  } catch {
    return null;
  }
}

async function loadOpenSandbox(): Promise<OpenSandboxModule> {
  return openSandboxSdk();
}

/**
 * The OpenSandbox server a manager drives and what it runs there: the image every machine runs,
 * the root of the machines' directories, the host labelled on each container, and how many
 * seconds a browser has to answer.
 */
export type SandboxHostSettings = {
  url: string;
  apiKey: string;
  image: string;
  workspaceRoot: string;
  hostId?: string | undefined;
  readySeconds?: number | undefined;
  /** A remote worker creates its own directories and serves only containers bearing this generation. */
  generation?: string | undefined;
};

/** What a manager calls: the SDK, loaded on first use when absent, and the wait between browser probes. */
export type SandboxDependencies = {
  sdk?: OpenSandboxModule | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
};

export class RunSandboxes {
  /** The image every machine runs: Chromium and the coding toolchains. */
  image: string;
  workspaceRoot: string;
  hostId: string | undefined;
  private config: ConnectionConfig;
  private readonly generation: string | undefined;
  private manager: SandboxManagerHandle | null = null;
  private sdk: OpenSandboxModule | null;
  private sleep: (ms: number) => Promise<void>;
  private readySeconds: number;
  /** The harness CLIs of each container this process created, by machine. */
  private carried = new Map<string, Harness[]>();

  constructor(settings: SandboxHostSettings, dependencies: SandboxDependencies = {}) {
    this.image = settings.image;
    this.workspaceRoot = settings.workspaceRoot;
    this.hostId = settings.hostId;
    this.generation = settings.generation;
    if (this.generation && !this.hostId) throw new SandboxError("remote worker needs a host id");
    this.config = connectionConfig(settings.url, settings.apiKey);
    this.readySeconds = settings.readySeconds ?? BROWSER_READY_SECONDS;
    this.sdk = dependencies.sdk ?? null;
    this.sleep = dependencies.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private async module(): Promise<OpenSandboxModule> {
    if (this.sdk) {
      return this.sdk;
    }
    this.sdk = await loadOpenSandbox();
    return this.sdk;
  }

  async start(): Promise<void> {
    const sdk = await this.module();
    this.manager = await Promise.resolve(sdk.SandboxManager.create(this.config));
  }

  async close(): Promise<void> {
    if (this.manager?.close) {
      await this.manager.close();
    }
    this.manager = null;
  }

  private requireManager(): SandboxManagerHandle {
    if (this.manager === null) {
      throw new SandboxError("sandbox manager is not started");
    }
    return this.manager;
  }

  private labels(machineId: string): SandboxLabels {
    if (!this.generation) return { machine_id: machineId };
    return { machine_id: machineId, host_id: this.hostId!, worker_generation: this.generation };
  }

  private assertAllocation(matches: SandboxInfo[], machineId: string): void {
    if (!this.generation) return;
    for (const info of matches) {
      if (info.metadata?.host_id !== this.hostId || info.metadata?.worker_generation !== this.generation ||
          info.metadata?.machine_id !== machineId) throw new SandboxError("stale worker allocation");
    }
  }

  /** The connection to a machine's container: the server's, with the token the container's command daemon requires. */
  private machineConnection(machineId: string): ConnectionConfig {
    return { ...this.config, headers: { [DAEMON_TOKEN_HEADER]: daemonToken(this.config.apiKey, machineId) } };
  }

  private async connect(id: string, machineId: string): Promise<SandboxHandle> {
    const sdk = await this.module();
    return sdk.Sandbox.connect(id, { connectionConfig: this.machineConnection(machineId) });
  }

  /**
   * The machine's running container, created when there is none. A container of another tier,
   * size, or image, or whose command daemon does not require this manager's token, is replaced;
   * the machine's directory, and every home in it, stays.
   */
  async ensure(machine: MachineSpec): Promise<SandboxHandle> {
    const manager = this.requireManager();
    const sdk = await this.module();
    const matches = await listSandboxes(manager, {
      states: ["Running"],
      metadata: this.labels(machine.id),
      pageSize: 100,
    });
    this.assertAllocation(matches, machine.id);
    const [first, extras] = splitRunning(matches);
    let keeper = first;
    for (const extra of extras) {
      await killSandbox(manager, extra.id);
    }
    const token = daemonToken(this.config.apiKey, machine.id);
    if (keeper !== null && !machineMatches(keeper.metadata, machine, this.image, token)) {
      await killSandbox(manager, keeper.id);
      keeper = null;
    }
    if (keeper !== null) {
      return this.connect(keeper.id, machine.id);
    }
    const directory = machineDirectory(this.workspaceRoot, machine.id);
    if (!this.generation) mkdirSync(directory, { recursive: true });
    const created = await sdk.Sandbox.create(this.image, {
      timeoutSeconds: null,
      env: { [DAEMON_TOKEN_ENV]: token },
      metadata: { ...machineMetadata(machine, { hostId: this.hostId, image: this.image, token }), ...this.labels(machine.id) },
      resource: machineResource(machine),
      volumes: [
        {
          name: "machine",
          host: { path: directory },
          mountPath: MACHINE_MOUNT,
          readOnly: false,
        },
      ],
      connectionConfig: this.machineConnection(machine.id),
    });
    await this.readHarnesses(machine.id, created);
    return created;
  }

  /**
   * The harness CLIs a new container's image lists; an image without the list carries none. A
   * container that cannot run the read leaves them unknown, and the warning names the machine.
   */
  private async readHarnesses(machineId: string, sandbox: SandboxHandle): Promise<void> {
    const execution = await runOrNull(sandbox, `cat ${HARNESS_LIST} 2>/dev/null || true`, 10);
    if (execution === null) {
      writeLog("warn", "the container could not run the harness list read", {
        operation: "machine.harnesses",
        machine_id: machineId,
      });
      return;
    }
    this.carried.set(machineId, [...new Set(stdoutOf(execution).split(/\s+/).filter(isHarness))]);
  }

  /** The harness CLIs the container this process last created for the machine carries. */
  harnessesOf(machineId: string): Harness[] | null {
    return this.carried.get(machineId) ?? null;
  }

  async connectRunning(machineId: string): Promise<SandboxHandle | null> {
    const manager = this.requireManager();
    const matches = await listSandboxes(manager, {
      states: ["Running"],
      metadata: this.labels(machineId),
      pageSize: 100,
    });
    this.assertAllocation(matches, machineId);
    const [keeper] = splitRunning(matches);
    return keeper === null ? null : this.connect(keeper.id, machineId);
  }

  /**
   * Starts the agent's display, Chrome, noVNC, and DevTools relay when they are not up, and waits
   * until they answer.
   */
  async startBrowser(sandbox: SandboxHandle, seat: AgentSeat): Promise<void> {
    const ports = seatPorts(seat);
    const command =
      `${BROWSER_START} ${seat.instanceId} ${ports.display} ${ports.vnc} ${ports.cdp} ${ports.cdpRelay} `
      + `${ports.novnc} ${seat.browserLanguage}`;
    // A start the sandbox cannot run is not reported here: the wait reports why the browser does not answer.
    await runOrNull(sandbox, command, this.readySeconds + 5);
    await this.waitForBrowser(sandbox, seat);
  }

  /**
   * Stops the agent's Chrome, display, and noVNC. Its profile and logins stay in its home. A
   * stop frees no slot, so a runtime that prints no proof is only noted.
   */
  async stopBrowser(sandbox: SandboxHandle, seat: AgentSeat): Promise<void> {
    const result = await this.runStop(sandbox, seat, "browser");
    if (stopProof(result, "browser", seat.instanceId) === "unverified") {
      writeLog("debug", "the runtime did not prove the browser stop", {
        operation: "browser.stop",
        agent_id: seat.agentId,
        instance_id: seat.instanceId,
        machine_id: seat.machineId,
      });
    }
  }

  /**
   * Stops every process the agent has on its machine, its browser, its terminal, and its
   * background commands, and removes its runtime files under /run/guilds. Throws when a process
   * outlives the stop, since it would still hold the slot's ports, and when the exit code is
   * missing, since nothing then says the stop went through. Returns whether the runtime proved
   * that no process of the instance survives.
   */
  async purgeAgent(sandbox: SandboxHandle, seat: AgentSeat): Promise<StopProof> {
    const result = await this.runStop(sandbox, seat, "purge");
    if (exitCodeOf(result) === undefined) {
      throw new SandboxError(`instance ${seat.instanceId} stop reported no exit code (purge)`);
    }
    return stopProof(result, "purge", seat.instanceId);
  }

  private async runStop(sandbox: SandboxHandle, seat: AgentSeat, mode: StopMode): Promise<CommandResult> {
    const result = await sandbox.commands.run(`${AGENT_STOP} ${seat.instanceId} ${mode}`, { timeoutSeconds: AGENT_STOP_SECONDS });
    const code = exitCodeOf(result);
    if (code !== undefined && code !== 0) {
      throw new SandboxError(`instance ${seat.instanceId} processes did not stop (${mode}, exit ${code})`);
    }
    return result;
  }

  async novncTarget(sandbox: SandboxHandle, seat: AgentSeat): Promise<[string, Record<string, string>]> {
    if (!sandbox.getEndpoint) {
      throw new SandboxError("sandbox cannot resolve endpoints");
    }
    const endpoint = await sandbox.getEndpoint(seatPorts(seat).novnc);
    return [endpointUrl(endpoint, this.config.protocol), requestHeaders(endpoint, this.config)];
  }

  /**
   * The upstream base and the host's headers for the agent's DevTools relay, which forwards to
   * its Chrome's loopback DevTools port.
   */
  async cdpTarget(sandbox: SandboxHandle, seat: AgentSeat): Promise<[string, Record<string, string>]> {
    if (!sandbox.getEndpoint) {
      throw new SandboxError("sandbox cannot resolve endpoints");
    }
    const endpoint = await sandbox.getEndpoint(seatPorts(seat).cdpRelay);
    return [endpointUrl(endpoint, this.config.protocol), requestHeaders(endpoint, this.config)];
  }

  /**
   * Starts the agent's terminal daemon when it is not already answering and returns the secret
   * path segment it serves under. The helper is idempotent, so a second call on a live daemon
   * returns the same secret.
   */
  async startCli(sandbox: SandboxHandle, seat: AgentSeat): Promise<string> {
    let result: CommandResult;
    try {
      const ports = seatPorts(seat);
      const command = `${CLI_ENTRYPOINT} ${seat.instanceId} ${ports.ttyd} ${ports.portsFrom} ${ports.portsTo}`;
      result = await sandbox.commands.run(command, {
        timeoutSeconds: CLI_START_SECONDS,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new SandboxError(`terminal failed to start: ${message}`);
    }
    const lines = stdoutOf(result).split("\n");
    const token = (lines[lines.length - 1] ?? "").trim();
    if (exitCodeOf(result) !== 0 || !CLI_TOKEN_RE.test(token)) {
      throw new SandboxError("terminal failed to start");
    }
    return token;
  }

  /**
   * The terminal's upstream base, the port's endpoint plus the daemon's secret path, and the
   * host's headers. The sandbox host's proxy drops `Authorization`, so the secret travels in the
   * path instead.
   */
  async cliTarget(sandbox: SandboxHandle, seat: AgentSeat, token: string): Promise<[string, Record<string, string>]> {
    if (!sandbox.getEndpoint) {
      throw new SandboxError("sandbox cannot resolve endpoints");
    }
    const endpoint = await sandbox.getEndpoint(seatPorts(seat).ttyd);
    return [`${endpointUrl(endpoint, this.config.protocol)}/t/${token}`, requestHeaders(endpoint, this.config)];
  }

  async waitForBrowser(sandbox: SandboxHandle, seat: AgentSeat): Promise<void> {
    const ports = seatPorts(seat);
    const command =
      `curl -sf -o /dev/null http://127.0.0.1:${ports.novnc}/vnc.html `
      + `&& curl -sf -o /dev/null http://127.0.0.1:${ports.cdp}/json/version `
      + `&& curl -sf -o /dev/null http://127.0.0.1:${ports.cdpRelay}/json/version`;
    for (let attempt = 0; attempt < this.readySeconds; attempt += 1) {
      if (exitCodeOf(await runOrNull(sandbox, command, 5)) === 0) {
        await this.resetHostHomePage(sandbox, ports.cdp);
        return;
      }
      await this.sleep(1000);
    }
    const detail = await this.browserFailureDetail(sandbox, seat);
    let message = "browser session failed to start";
    if (detail) {
      message = `${message}\n${detail}`;
    }
    throw new SandboxError(message);
  }

  private async resetHostHomePage(sandbox: SandboxHandle, cdpPort: number): Promise<void> {
    const pages = await this.runText(sandbox, `curl -sf http://127.0.0.1:${cdpPort}/json/list || true`);
    if (!browserNeedsBlankReset(pages)) {
      return;
    }
    // A navigation the sandbox cannot run leaves the error page in noVNC; the pane still opens.
    await runOrNull(sandbox, blankNavigate(cdpPort), 20);
  }

  private async browserFailureDetail(sandbox: SandboxHandle, seat: AgentSeat): Promise<string> {
    const ports = seatPorts(seat);
    const vnc = await this.runText(
      sandbox,
      `curl -sf -o /dev/null -w '%{http_code}' http://127.0.0.1:${ports.novnc}/vnc.html || echo down`,
    );
    const cdp = await this.runText(
      sandbox,
      `curl -sf -o /dev/null -w '%{http_code}' http://127.0.0.1:${ports.cdp}/json/version || echo down`,
    );
    const relay = await this.runText(
      sandbox,
      `curl -sf -o /dev/null -w '%{http_code}' http://127.0.0.1:${ports.cdpRelay}/json/version || echo down`,
    );
    const log = await this.runText(sandbox, `tail -n 80 ${agentRunDir(seat.instanceId)}/browser.log || true`);
    const parts = [`vnc=${vnc || "down"}`, `cdp=${cdp || "down"}`, `relay=${relay || "down"}`];
    if (log) {
      parts.push(log);
    }
    return parts.join("\n");
  }

  /** What the command printed; empty when it printed nothing or the sandbox could not run it. */
  private async runText(sandbox: SandboxHandle, command: string): Promise<string> {
    return stdoutOf(await runOrNull(sandbox, command, 5));
  }

  async listRunningMachineIds(): Promise<Set<string>> {
    const manager = this.requireManager();
    const matches = await listSandboxes(manager, { states: ["Running"], pageSize: 100 });
    const machineIds = new Set<string>();
    for (const { metadata } of matches) {
      if (this.generation && (metadata?.host_id !== this.hostId || metadata?.worker_generation !== this.generation)) continue;
      const machineId = metadata?.machine_id;
      if (machineId !== undefined) {
        machineIds.add(machineId);
      }
    }
    return machineIds;
  }

  async destroy(machineId: string): Promise<void> {
    const manager = this.requireManager();
    const matches = await listSandboxes(manager, { metadata: this.labels(machineId), pageSize: 100 });
    this.assertAllocation(matches, machineId);
    for (const info of matches) {
      await killSandbox(manager, info.id);
    }
  }

  /** Destroys every sandbox that runs one agent alone, labelled with `agent_id`. */
  async destroyAgentSandboxes(): Promise<number> {
    if (this.generation) return 0;
    const manager = this.requireManager();
    let count = 0;
    for (const info of await listSandboxes(manager, { pageSize: 100 })) {
      if (info.metadata !== undefined && "agent_id" in info.metadata) {
        await killSandbox(manager, info.id);
        count += 1;
      }
    }
    return count;
  }
}
