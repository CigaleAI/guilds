import { isInstanceId, type AgentId, type InstanceId } from "../lib/instance-ids.js";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { HARNESS_LIST, isHarness } from "../coding/harnesses.js";
import type { Harness } from "../db/schema/index.js";
import { agentHome } from "../lib/agent-file.js";
import { KeyedLock } from "../lib/lock.js";
import { within } from "../lib/within.js";
import { errorMessage, writeLog } from "../observability/log.js";
import { agentDirectory } from "../machines/index.js";
import type { AgentScript } from "../scripts/catalog.js";
import { SCRIPTS_DIR } from "../scripts/validation.js";
import { materialiseScripts } from "../scripts/materialise.js";
import type { RunScriptSnapshot } from "../db/schema/index.js";
import { DAEMON_TOKEN_ENV, DAEMON_TOKEN_HEADER, daemonToken } from "./daemon-token.js";
import { MAIN_COMMAND } from "./kill-order.js";
import { INSTANCE_PORTS } from "./ports.js";
import {
  containerOwner,
  identityLabels,
  isListedContainer,
  isRunning,
  isStarting,
  LOCAL_HOST,
  NO_BROWSER,
  machinePool,
  poolHolding,
  runtimeContainer,
  runtimeLabels,
  runtimeFits,
  RuntimeOwnershipError,
  runtimeResource,
  type ContainerListing,
  type ContainerRemoval,
  type OwnerLabels,
  type RuntimeContainer,
  type RuntimeKey,
  type RuntimeLabels,
  type RuntimeSpec,
  type StartedRuntime,
} from "./runtime.js";
import { listSandboxes } from "./listing.js";
import {
  commandOptions,
  connectionExpecting,
  endpointHeaders,
  exitCodeOf,
  killSandbox,
  openSandboxSdk,
  SandboxError,
  SandboxTakenError,
  stderrOf,
  stdoutOf,
  type CommandResult,
  type ConnectionConfig,
  type OpenSandboxModule,
  type SandboxCommands,
  type SandboxEndpoint,
  type SandboxHandle,
  type SandboxInfo,
  type SandboxManagerHandle,
} from "./sdk.js";

export const BROWSER_PROFILE = ".browser";
export const BROWSER_START = "/usr/local/bin/agent-browser-start";
/** Closes an instance's browser before its container goes, so Chrome saves its profile. */
export const BROWSER_STOP = "/usr/local/bin/agent-browser-stop";
export const BROWSER_READY_SECONDS = 60;
/** How long the end of a container waits for its browser to close: more than the helper takes at most. */
const BROWSER_STOP_SECONDS = 15;
export const CLI_ENTRYPOINT = "/usr/local/bin/agent-cli-start";
export const CLI_START_SECONDS = 20;
/** How often, and how far apart, a manager looks at a container that is starting or going. */
const SETTLE_POLLS = 20;
const SETTLE_POLL_MS = 500;
/** The in-container directory of an agent's runtime files: git tokens, process ids, logs. */
export const AGENT_RUN_ROOT = "/run/guilds";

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

/**
 * An instance as its container serves it: the agent it works for, the instance whose home and
 * runtime folder it reaches, the machine whose pool its container is in, and Chrome's language.
 */
export type AgentSeat = {
  agentId: AgentId;
  instanceId: InstanceId;
  machineId: string;
  browserLanguage: string;
};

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

export function seatEnvironment(seat: Pick<AgentSeat, "instanceId">): SeatEnvironment {
  const home = agentHome(seat.instanceId);
  return {
    HOME: home,
    GUILDS_AGENT_HOME: home,
    PORT: String(INSTANCE_PORTS.portsFrom),
    GUILDS_PORTS: `${INSTANCE_PORTS.portsFrom}-${INSTANCE_PORTS.portsTo}`,
  };
}

/**
 * An instance's sandbox as its agent sees it: every command runs in the agent's home, with the
 * agent's environment under whatever the call adds. Files and interrupts are the sandbox's.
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
 * The OpenSandbox server a manager drives and what it runs there: the image every instance runs,
 * the root of the machines' directories, the install and the host labelled on each container, and
 * how many seconds a browser has to answer.
 */
export type SandboxHostSettings = {
  url: string;
  apiKey: string;
  image: string;
  workspaceRoot: string;
  /** This install's id: the manager acts on its containers, and leaves another install's alone. */
  installId: string;
  /** The host the server runs on; `LOCAL_HOST` for a manager whose every machine is on one. */
  hostId?: string | undefined;
  readySeconds?: number | undefined;
  /** A remote worker creates its own directories and serves only containers bearing this generation. */
  generation?: string | undefined;
};

/** That a container stays after it was killed, and why the server last refused, when it did. */
function notStopping(refusal: string): string {
  return `its container does not stop${refusal && `: ${refusal}`}`;
}

/** The instance's one container when it is the one these labels would create, running or still starting; null otherwise. */
function heldContainer(found: readonly SandboxInfo[], labels: RuntimeLabels): SandboxInfo | null {
  const [only, ...others] = found;
  const settles = only !== undefined && others.length === 0 && runtimeFits(only.metadata, labels)
    && (isRunning(only) || isStarting(only));
  return settles ? only : null;
}

/** What a manager calls: the SDK, loaded on first use when absent, and the wait between browser probes. */
export type SandboxDependencies = {
  sdk?: OpenSandboxModule | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
};

export class RunSandboxes {
  /** The image every instance runs: Chromium and the coding toolchains. */
  image: string;
  workspaceRoot: string;
  hostId: string;
  private config: ConnectionConfig;
  private readonly generation: string | undefined;
  /** What this manager's containers carry, and another's do not. */
  private readonly owner: OwnerLabels;
  private manager: SandboxManagerHandle | null = null;
  private sdk: OpenSandboxModule | null;
  private sleep: (ms: number) => Promise<void>;
  private readySeconds: number;
  /** The harness CLIs of the last container this process created in each machine's pool. */
  private carried = new Map<string, Harness[]>();
  /** One create at a time in each pool, by its name. */
  private readonly pools = new KeyedLock();

  constructor(settings: SandboxHostSettings, dependencies: SandboxDependencies = {}) {
    this.image = settings.image;
    this.workspaceRoot = settings.workspaceRoot;
    this.hostId = settings.hostId ?? LOCAL_HOST;
    this.generation = settings.generation;
    this.owner = {
      install_id: settings.installId,
      host_id: this.hostId,
      ...(settings.generation ? { worker_generation: settings.generation } : {}),
    };
    if (this.generation && !settings.hostId) throw new SandboxError("remote worker needs a host id");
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

  /**
   * Every container of the instance, in any state; refused when one is another install's or
   * worker's, which then holds the identity.
   */
  private async containersOf(instanceId: InstanceId): Promise<SandboxInfo[]> {
    const found = await listSandboxes(this.requireManager(), { metadata: { instance_id: instanceId } });
    if (found.some((info) => containerOwner(info, this.owner) === "foreign")) {
      throw new RuntimeOwnershipError(instanceId, "a container of another install or worker holds its identity");
    }
    return found;
  }

  /** The token the command daemon of an instance's container requires. */
  private tokenOf(instanceId: InstanceId): string {
    return daemonToken(this.config.apiKey, this.owner.install_id, instanceId);
  }

  /** The connection to an instance's container: the server's, with the token the container's command daemon requires. */
  private instanceConnection(instanceId: InstanceId): ConnectionConfig {
    return { ...this.config, headers: { [DAEMON_TOKEN_HEADER]: this.tokenOf(instanceId) } };
  }

  private async connect(id: string, instanceId: InstanceId): Promise<SandboxHandle> {
    const sdk = await this.module();
    return sdk.Sandbox.connect(id, { connectionConfig: this.instanceConnection(instanceId) });
  }

  /** The labels a container of `spec` made by the start `creation` carries here. */
  private labelsOf(spec: RuntimeSpec, creation: string): RuntimeLabels {
    const token = this.tokenOf(spec.instanceId);
    return runtimeLabels(spec, { creation, image: this.image, token, owner: this.owner });
  }

  /** Whether the instance has one container, running, and it is the one `spec` would create, the pool it was left in aside. */
  async fits(spec: RuntimeSpec): Promise<boolean> {
    const held = heldContainer(await this.containersOf(spec.instanceId), this.labelsOf(spec, ""));
    return held !== null && isRunning(held);
  }

  /**
   * The instance's running container: the one that holds its identity when it fits `spec`, else a
   * new one of `creation`, which no container had, made once the other is gone. The server makes
   * one container of `creation` at most: a create it answers ends the call, and one it refuses
   * made none. The home stays. Throws `RuntimeOwnershipError` when the identity stays with a
   * container that is neither.
   */
  async ensure(spec: RuntimeSpec, creation: string): Promise<StartedRuntime> {
    const { instanceId } = spec;
    const labels = this.labelsOf(spec, creation);
    const closed = new Set<string>();
    let reason = "";
    for (let poll = 0; poll < SETTLE_POLLS; poll += 1) {
      const found = await this.containersOf(instanceId);
      const held = heldContainer(found, labels);
      const adopted = held === null ? null : await this.adopt(held, instanceId);
      if (adopted !== null) {
        return adopted;
      }
      if (held !== null) {
        reason = "its container is still starting";
      } else if (found.length > 0) {
        reason = notStopping(await this.removeAll(found, closed));
      } else {
        const created = await this.create(spec, labels);
        if (created !== null) {
          await this.readHarnesses(spec.machine.id, created);
          return { sandbox: created, creation, machineId: spec.machine.id };
        }
        reason = "a container it does not recognise holds its identity";
      }
      if (poll > 0) {
        await this.sleep(SETTLE_POLL_MS);
      }
    }
    throw new RuntimeOwnershipError(instanceId, reason);
  }

  /**
   * The container that holds the instance's identity, connected to; null while it does not run, or
   * when another took its place before the connection was made.
   */
  private async adopt(held: SandboxInfo, instanceId: InstanceId): Promise<StartedRuntime | null> {
    const listed = runtimeContainer(held, this.hostId);
    if (listed?.running !== true || listed.creation === null) {
      return null;
    }
    const sandbox = await this.connect(held.id, instanceId);
    const present = await this.containersOf(instanceId);
    return present.some((info) => isListedContainer(info, listed))
      ? { sandbox, creation: listed.creation, machineId: listed.machineId }
      : null;
  }

  /**
   * Removes the containers that serve the whole machine the instance's home is stored under: each
   * mounts every home there. Throws `RuntimeOwnershipError` when one is another's, or stays.
   */
  private async removeShared({ instanceId, homeMachineId }: RuntimeSpec): Promise<void> {
    await this.confirmGone(instanceId, async () => {
      const shared = (await listSandboxes(this.requireManager(), { metadata: { machine_id: homeMachineId } }))
        .filter((info) => info.metadata?.instance_id === undefined);
      if (shared.some((info) => containerOwner(info, this.owner) === "foreign")) {
        throw new RuntimeOwnershipError(instanceId, "a container of another install or worker mounts its home");
      }
      return shared;
    });
  }

  /**
   * Creates the instance's container; null when another took its identity first. What is in its pool
   * is read, and the create that sets the pool's limits answered, before the next create in it, so
   * each knows the size of every container created before it.
   */
  private async create(spec: RuntimeSpec, labels: RuntimeLabels): Promise<SandboxHandle | null> {
    const sdk = await this.module();
    const { instanceId, homeMachineId } = spec;
    await this.removeShared(spec);
    const pool = machinePool(spec.machine, this.owner.install_id);
    // A worker with a generation makes its own directories.
    const home = this.generation
      ? agentDirectory(this.workspaceRoot, homeMachineId, instanceId)
      : prepareWorkspace(this.workspaceRoot, homeMachineId, instanceId);
    try {
      return await this.pools.run(pool.name, async () => {
        const inPool = await listSandboxes(this.requireManager(), { metadata: { pool: pool.name } });
        return sdk.Sandbox.create(this.image, {
          timeoutSeconds: null,
          env: { [DAEMON_TOKEN_ENV]: this.tokenOf(instanceId) },
          metadata: labels,
          resource: runtimeResource(spec),
          entrypoint: MAIN_COMMAND,
          volumes: [{ name: "home", host: { path: home }, mountPath: agentHome(instanceId), readOnly: false }],
          extensions: { sandboxId: instanceId, pool: poolHolding(pool, inPool) },
          connectionConfig: this.instanceConnection(instanceId),
        });
      });
    } catch (error) {
      if (error instanceof SandboxTakenError) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Kills every container `find` lists and returns once it lists none, which is what proves a
   * container gone. Throws `RuntimeOwnershipError` when one stays listed.
   */
  private async confirmGone(owner: string, find: () => Promise<SandboxInfo[]>): Promise<void> {
    let refusal = "";
    const closed = new Set<string>();
    for (let poll = 0; poll < SETTLE_POLLS; poll += 1) {
      const found = await find();
      if (found.length === 0) {
        return;
      }
      if (poll > 0) {
        await this.sleep(SETTLE_POLL_MS);
      }
      refusal = await this.removeAll(found, closed);
    }
    throw new RuntimeOwnershipError(owner, notStopping(refusal));
  }

  /**
   * Kills the containers, each once its browser was asked to close; why the server last refused,
   * empty when it refused none. `closed` keeps the ids asked, each once: one whose browser does not
   * close goes all the same.
   */
  private async removeAll(containers: readonly SandboxInfo[], closed: Set<string>): Promise<string> {
    let refusal = "";
    for (const info of containers) {
      if (!closed.has(info.id)) {
        closed.add(info.id);
        const kept = await this.browserRefusal(info);
        if (kept) {
          writeLog("warn", kept, { operation: "browser.stop", instance_id: info.metadata?.instance_id ?? null });
        }
      }
      refusal = (await this.killRefusal(info)) || refusal;
    }
    return refusal;
  }

  /**
   * Closes the browser in a running instance's container, so Chrome writes the cookies and logins
   * it holds in memory to the profile, which outlives the container. Returns why it did not close
   * in time, empty when it did or there is none.
   */
  private async browserRefusal(info: SandboxInfo): Promise<string> {
    const { instance_id: instanceId = "", browser = NO_BROWSER } = info.metadata ?? {};
    if (!isRunning(info) || browser === NO_BROWSER || !isInstanceId(instanceId)) {
      return "";
    }
    try {
      const run = this.connect(info.id, instanceId)
        .then((sandbox) => sandbox.commands.run(`${BROWSER_STOP} ${instanceId}`, { timeoutSeconds: BROWSER_STOP_SECONDS }));
      const result = await within(run, BROWSER_STOP_SECONDS * 1000, "closing the browser");
      return exitCodeOf(result) === 0 ? "" : `closing the browser failed: ${stderrOf(result)}`;
    } catch (error) {
      return errorMessage(error);
    }
  }

  /**
   * Kills the container `info` was read from, and no other that has its sandbox id by now; why the
   * server refused, empty when it did not. One already gone or replaced is refused too.
   */
  private async killRefusal(info: SandboxInfo): Promise<string> {
    const sdk = await this.module();
    const manager = await sdk.SandboxManager.create(connectionExpecting(this.config, identityLabels(info.metadata)));
    try {
      await killSandbox(manager, info.id);
      return "";
    } catch (error) {
      return errorMessage(error);
    } finally {
      await manager.close?.();
    }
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

  /** The harness CLIs the container this process last created in the machine's pool carries. */
  harnessesOf(machineId: string): Harness[] | null {
    return this.carried.get(machineId) ?? null;
  }

  /**
   * The instance's running container, with the creation and the machine its labels name; null when
   * it has none, or when another took its place before the connection was made.
   */
  async connectRunning({ instanceId }: RuntimeKey): Promise<StartedRuntime | null> {
    const running = (await this.containersOf(instanceId)).find(isRunning);
    return running === undefined ? null : this.adopt(running, instanceId);
  }

  /**
   * Starts the agent's display, Chrome, noVNC, and DevTools relay when they are not up, and waits
   * until they answer.
   */
  async startBrowser(sandbox: SandboxHandle, seat: AgentSeat): Promise<void> {
    const ports = INSTANCE_PORTS;
    const command =
      `${BROWSER_START} ${seat.instanceId} ${ports.display} ${ports.vnc} ${ports.cdp} ${ports.cdpRelay} `
      + `${ports.novnc} ${seat.browserLanguage}`;
    // A start the sandbox cannot run is not reported here: the wait reports why the browser does not answer.
    await runOrNull(sandbox, command, this.readySeconds + 5);
    await this.waitForBrowser(sandbox, seat);
  }

  async novncTarget(sandbox: SandboxHandle): Promise<[string, Record<string, string>]> {
    if (!sandbox.getEndpoint) {
      throw new SandboxError("sandbox cannot resolve endpoints");
    }
    const endpoint = await sandbox.getEndpoint(INSTANCE_PORTS.novnc);
    return [endpointUrl(endpoint, this.config.protocol), requestHeaders(endpoint, this.config)];
  }

  /**
   * The upstream base and the host's headers for the agent's DevTools relay, which forwards to
   * its Chrome's loopback DevTools port.
   */
  async cdpTarget(sandbox: SandboxHandle): Promise<[string, Record<string, string>]> {
    if (!sandbox.getEndpoint) {
      throw new SandboxError("sandbox cannot resolve endpoints");
    }
    const endpoint = await sandbox.getEndpoint(INSTANCE_PORTS.cdpRelay);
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
      const { ttyd, portsFrom, portsTo } = INSTANCE_PORTS;
      const command = `${CLI_ENTRYPOINT} ${seat.instanceId} ${ttyd} ${portsFrom} ${portsTo}`;
      result = await sandbox.commands.run(command, {
        timeoutSeconds: CLI_START_SECONDS,
      });
    } catch (error) {
      throw new SandboxError(`terminal failed to start: ${errorMessage(error)}`);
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
  async cliTarget(sandbox: SandboxHandle, _seat: AgentSeat, token: string): Promise<[string, Record<string, string>]> {
    if (!sandbox.getEndpoint) {
      throw new SandboxError("sandbox cannot resolve endpoints");
    }
    const endpoint = await sandbox.getEndpoint(INSTANCE_PORTS.ttyd);
    return [`${endpointUrl(endpoint, this.config.protocol)}/t/${token}`, requestHeaders(endpoint, this.config)];
  }

  async waitForBrowser(sandbox: SandboxHandle, seat: Pick<AgentSeat, "instanceId">): Promise<void> {
    const ports = INSTANCE_PORTS;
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

  private async browserFailureDetail(sandbox: SandboxHandle, seat: Pick<AgentSeat, "instanceId">): Promise<string> {
    const ports = INSTANCE_PORTS;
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

  /**
   * Every container on this manager's host of a machine or an instance, another install's or
   * worker's left out. The server is asked for every sandbox: its filter names the labels one
   * carries, and a container that names no install carries none to ask for.
   */
  async listContainers(): Promise<ContainerListing> {
    const listed = await listSandboxes(this.requireManager(), {});
    const containers = listed
      .filter((info) => containerOwner(info, this.owner) !== "foreign")
      .flatMap((info) => runtimeContainer(info, this.hostId) ?? []);
    return { containers, unreadMachines: [] };
  }

  /** The instance's containers, in any state, read now; refused when one is another install's or worker's. */
  async listInstanceContainers({ instanceId }: RuntimeKey): Promise<RuntimeContainer[]> {
    return (await this.containersOf(instanceId)).flatMap((info) => runtimeContainer(info, this.hostId) ?? []);
  }

  /** Stops the instance: its container removed, its home kept. Returns once the server lists none. */
  async destroy({ instanceId }: RuntimeKey): Promise<void> {
    await this.confirmGone(instanceId, () => this.containersOf(instanceId));
  }

  /** Removes one listed container, never one that has its sandbox id since. Returns once the server no longer lists it. */
  async removeContainer(container: RuntimeContainer): Promise<ContainerRemoval> {
    const { sandboxId, instanceId, machineId } = container;
    const metadata = instanceId === null ? { machine_id: machineId } : { instance_id: instanceId };
    let holders: SandboxInfo[] = [];
    await this.confirmGone(sandboxId, async () => {
      holders = (await listSandboxes(this.requireManager(), { metadata })).filter((info) => info.id === sandboxId);
      return holders.filter((info) => containerOwner(info, this.owner) !== "foreign" && isListedContainer(info, container));
    });
    return holders.length > 0 ? "replaced" : "removed";
  }
}
