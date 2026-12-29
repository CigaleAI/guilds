// The OpenSandbox SDK as the orchestrator calls it: the shapes it speaks in, the readers that take
// each of their spellings, camelCase and snake_case alike, its loading, and the wrappers that map
// its JS signatures onto one surface.
//
// The SDK's module is loaded at run time, from a path the environment may substitute, and the
// package installed from source carries no built types. This module is therefore where the
// application decides what it got: `isSandboxSdk` when the module loads, and
// `isSandboxManagerHandle` and `isRawSandboxHandle` when the SDK hands over a manager or a sandbox.
// Past those three, every value is of the type this module names for it.
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { orchestratorRoot } from "../lib/paths.js";
import { errorMessage, writeLog } from "../observability/log.js";
import { endedBeforeDaemon } from "./kill-order.js";

export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxError";
  }
}

/** The server already holds a container with the identity a create named. */
export class SandboxTakenError extends SandboxError {
  constructor(sandboxId: string) {
    super(`a container already holds the identity ${sandboxId}`);
    this.name = "SandboxTakenError";
  }
}

/** The server could not give a machine's resource pool its limits, so it created no container in it. */
export class SandboxPoolError extends SandboxError {
  constructor(machineId: string, reason: string) {
    super(`the instance cannot start: the resource pool of machine ${machineId} is not in place: ${reason}`);
    this.name = "SandboxPoolError";
  }
}

export type ConnectionConfig = {
  domain: string;
  protocol: string;
  apiKey: string;
  requestTimeoutSeconds: number;
  useServerProxy: boolean;
  disableMetrics: boolean;
  /** What every request adds, those the sandbox server passes on to the servers in a sandbox included. */
  headers?: Record<string, string>;
};

/** A moment as the SDK reports it: a date, its text, or milliseconds since the epoch. */
export type SandboxTime = Date | string | number;

/** The labels a container carries, by name. */
export type SandboxLabels = Record<string, string>;

/** A sandbox as its manager lists or describes it: its id, its state, its creation and expiry, and its labels. */
export type SandboxInfo = {
  id: string;
  /** `Running`, `Pending` for one created and not started yet, or a state it does not run in. */
  status?: { state: string };
  created_at?: SandboxTime;
  createdAt?: SandboxTime;
  expires_at?: SandboxTime | null;
  expiresAt?: SandboxTime | null;
  metadata?: SandboxLabels;
};

export type SandboxEndpoint = {
  endpoint: string;
  headers?: Record<string, string>;
  build_request_headers?: (config: ConnectionConfig) => Record<string, string>;
  buildRequestHeaders?: (config: ConnectionConfig) => Record<string, string>;
};

/** A line a command printed, without its line break. */
export type OutputLine = { text?: string };

/** A command's result as the SDK returns it, whose exit code comes under either spelling. */
export type CommandResult = {
  id?: string;
  exit_code?: number | null;
  exitCode?: number | null;
  logs?: { stdout?: OutputLine[]; stderr?: OutputLine[] };
};

/** What a command reports once it starts: its execution id, which interrupts it. */
export type CommandInit = { id?: string };

/** What hears a command start. */
export type CommandInitHandler = (init: CommandInit) => Promise<void> | void;

/** The hooks a command calls as it runs: the one that hears it start, under either spelling. */
export type CommandHandlers = {
  onInit?: CommandInitHandler;
  on_init?: CommandInitHandler;
};

/** How a command runs: its time limit, its directory, whether it detaches, and what it adds to the environment. */
export type CommandOptions = {
  timeoutSeconds?: number;
  workingDirectory?: string;
  background?: boolean;
  envs?: Record<string, string>;
};

/** How a caller asks for a command: each option under either spelling, the start hook among them. */
export type CommandRunOptions = CommandOptions
  & CommandHandlers
  & {
    timeout?: number;
    working_directory?: string;
    env?: Record<string, string>;
  };

export type SandboxCommands = {
  run(command: string, opts?: CommandRunOptions, handlers?: CommandHandlers): Promise<CommandResult>;
  createSession?(workingDirectory?: string): Promise<string>;
  runInSession?(sessionId: string, command: string): Promise<CommandResult>;
  deleteSession?(sessionId: string): Promise<void>;
  interrupt?(executionId: string): Promise<void>;
  getCommandStatus?(executionId: string): Promise<{ running?: boolean }>;
};

/** Where the SDK opens a session: the directory its commands start in. */
type SessionOptions = { workingDirectory?: string };

/** A sandbox's commands as the SDK hands them over, whose session takes its directory as an option. */
type RawSandboxCommands = Omit<SandboxCommands, "createSession"> & {
  createSession?(options?: SessionOptions): Promise<string>;
};

/** Control access is pinned to the worker allocation that returned the handle. */
export type SandboxControl = {
  harnessMcpUrl: string;
  current(): Promise<boolean>;
};

export type SandboxHandle = {
  control?: SandboxControl;
  id: string;
  commands: SandboxCommands;
  files?: SandboxFiles;
  getEndpoint?(port: number): Promise<SandboxEndpoint>;
  close?(): Promise<void>;
  destroy?(): Promise<void>;
};

/** A sandbox as the SDK hands it over, which may name its teardown `kill`. */
type RawSandboxHandle = Omit<SandboxHandle, "commands"> & {
  commands: RawSandboxCommands;
  kill?: () => Promise<void>;
};

/** A sandbox's file API: writes, moves, listings and deletes, each under either spelling. */
export type SandboxFiles = {
  writeFiles(entries: Array<{ path: string; data?: string | Uint8Array | ArrayBuffer }>): Promise<void>;
  moveFiles(entries: Array<{ src: string; dest: string }>): Promise<void>;
  listDirectory?(entry: { path: string; depth?: number }): Promise<Array<{ path: string; type?: string }>>;
  deleteFiles(paths: string[]): Promise<void>;
  write_files?(entries: Array<{ path: string; data?: string | Uint8Array | ArrayBuffer }>): Promise<void>;
  move_files?(entries: Array<{ src: string; dest: string }>): Promise<void>;
  list_directory?(entry: { path: string; depth?: number }): Promise<Array<{ path: string; type?: string }>>;
  delete_files?(paths: string[]): Promise<void>;
};

/** Where a listed page stands among those that match, under either spelling: whether another follows it, and how many match. */
type ListPagination = { hasNextPage?: boolean; has_next_page?: boolean; totalItems?: number; total_items?: number };

/** One page of the sandboxes a manager lists; without `pagination` it is the only one. */
type ListMatches = {
  sandbox_infos?: SandboxInfo[];
  sandboxInfos?: SandboxInfo[];
  items?: SandboxInfo[];
  pagination?: ListPagination;
};

/** What a manager is asked to list: the sandboxes in these states that carry these labels, a page at a time. */
export type SandboxFilter = {
  states?: string[];
  metadata?: SandboxLabels;
  /** Which page, counted from 1; the first when absent. */
  page?: number;
  pageSize?: number;
  page_size?: number;
};

export type SandboxManagerHandle = {
  listSandboxInfos?(filter: SandboxFilter): Promise<ListMatches>;
  list_sandbox_infos?(filter: SandboxFilter): Promise<ListMatches>;
  killSandbox?(id: string): Promise<void>;
  kill_sandbox?(id: string): Promise<void>;
  getSandboxInfo?(id: string): Promise<SandboxInfo>;
  close?(): Promise<void>;
};

/** What a sandbox is created with, as OpenSandbox takes it: CPUs and memory with a `Mi` suffix. */
export type SandboxResource = { cpu: string; memory: string };

/** A host directory a sandbox mounts: where it is on the host, where it is mounted, and whether read-only. */
export type SandboxVolume = {
  name: string;
  host: { path: string };
  mountPath?: string;
  mount_path?: string;
  readOnly?: boolean;
  read_only?: boolean;
};

/** The connection a sandbox is reached through, under either spelling. */
export type SandboxConnectOptions = {
  connectionConfig?: ConnectionConfig;
  connection_config?: ConnectionConfig;
};

/**
 * What this project's OpenSandbox server (`scripts/opensandbox-server.patch`) takes beside the
 * SDK's own options: the sandbox's id, which a second sandbox is refused, and the pool its
 * container is created in.
 */
export type SandboxExtensions = { sandboxId?: string; pool?: SandboxPool };

/**
 * A resource pool: what its containers may use together, each still under its own size. Its name
 * is a letter or digit, then letters, digits, and `_`, 64 at most. The server gives the pool these limits
 * before it creates a container in it.
 */
export type SandboxPool = { name: string; cpu: number; memoryMib: number; maxProcesses: number };

/** What a sandbox is created with: its lifetime, environment, labels, size, mounts, entrypoint, extensions, and connection. */
export type SandboxCreateOptions = SandboxConnectOptions & {
  timeoutSeconds?: number | null;
  timeout?: number | null;
  env?: Record<string, string>;
  metadata?: SandboxLabels;
  resource?: SandboxResource;
  volumes?: SandboxVolume[];
  entrypoint?: string[];
  extensions?: SandboxExtensions;
};

export type OpenSandboxModule = {
  SandboxManager: {
    create(config: ConnectionConfig): SandboxManagerHandle | Promise<SandboxManagerHandle>;
  };
  Sandbox: {
    create(image: string, options: SandboxCreateOptions): Promise<SandboxHandle>;
    connect(id: string, options: SandboxConnectOptions): Promise<SandboxHandle>;
  };
};

/** What the SDK's manager is created with: the connection. */
export type RawManagerOptions = { connectionConfig: ConnectionConfig };

/** A mount as the SDK takes it: the host directory, where it is mounted, and whether read-only. */
export type RawVolume = { name: string; host: { path: string }; mountPath: string; readOnly: boolean };

/** The server's extensions under the keys it reads them by. */
export type RawExtensions = {
  "opensandbox.extensions.sandbox-id"?: string;
  "opensandbox.extensions.resource-pool"?: string;
  "opensandbox.extensions.resource-pool-cpu-millis"?: string;
  "opensandbox.extensions.resource-pool-memory-mib"?: string;
  "opensandbox.extensions.resource-pool-pids"?: string;
};

/** What the SDK creates a sandbox from: its image, lifetime, labels, size, mounts, extensions, and connection. */
export type RawCreateOptions = {
  image: string;
  timeoutSeconds: number | null | undefined;
  env: Record<string, string> | undefined;
  metadata: SandboxLabels | undefined;
  resource: SandboxResource | undefined;
  volumes: RawVolume[] | undefined;
  entrypoint: string[] | undefined;
  extensions: RawExtensions | undefined;
  /** The SDK does not wait for the sandbox to answer: `connectCreated` does. */
  skipHealthCheck: true;
  connectionConfig: ConnectionConfig | undefined;
};

/** What the SDK connects to a running sandbox with: its id and the connection. */
export type RawConnectOptions = { sandboxId: string; connectionConfig: ConnectionConfig | undefined };

/**
 * The OpenSandbox SDK as its module exports it: the manager's class and the sandbox's, each with
 * the calls made of it. What each call takes is known; what each returns is checked to be a
 * manager or a sandbox before it is wrapped.
 */
export type SandboxSdk = {
  SandboxManager: { create(options: RawManagerOptions): unknown };
  Sandbox: {
    create(options: RawCreateOptions): Promise<unknown>;
    connect(options: RawConnectOptions): Promise<unknown>;
  };
};

const MANAGER_METHODS = [
  "listSandboxInfos",
  "list_sandbox_infos",
  "killSandbox",
  "kill_sandbox",
  "getSandboxInfo",
  "close",
] as const;
const HANDLE_METHODS = ["getEndpoint", "close", "destroy", "kill"] as const;

/** Whether the SDK's manager class, or the object standing for it, has `create`. */
function isManagerClass(value: unknown): value is SandboxSdk["SandboxManager"] {
  if (typeof value !== "function" && (typeof value !== "object" || value === null)) {
    return false;
  }
  return typeof Reflect.get(value, "create") === "function";
}

/** Whether the SDK's sandbox class, or the object standing for it, has `create` and `connect`. */
function isSandboxClass(value: unknown): value is SandboxSdk["Sandbox"] {
  if (typeof value !== "function" && (typeof value !== "object" || value === null)) {
    return false;
  }
  return typeof Reflect.get(value, "create") === "function" && typeof Reflect.get(value, "connect") === "function";
}

/** Whether a module exports the SDK's calls: `SandboxManager.create`, `Sandbox.create`, `Sandbox.connect`. */
function isSandboxSdk(value: unknown): value is SandboxSdk {
  return (
    typeof value === "object"
    && value !== null
    && isManagerClass(Reflect.get(value, "SandboxManager"))
    && isSandboxClass(Reflect.get(value, "Sandbox"))
  );
}

/** Whether the SDK's manager is an object whose methods, under each spelling it has, are functions. */
function isSandboxManagerHandle(value: unknown): value is SandboxManagerHandle {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  for (const name of MANAGER_METHODS) {
    const method: unknown = Reflect.get(value, name);
    if (method !== undefined && typeof method !== "function") {
      return false;
    }
  }
  return true;
}

/** Whether a sandbox's commands can run a command. */
function isCommandRunner(value: unknown): value is RawSandboxCommands {
  return typeof value === "object" && value !== null && typeof Reflect.get(value, "run") === "function";
}

/** Whether a sandbox's files are an object, or absent. */
function isFilesApi(value: unknown): value is SandboxFiles | undefined {
  return value === undefined || (typeof value === "object" && value !== null);
}

/** Whether the SDK's sandbox has an id and a command runner, and its other members are of their types. */
function isRawSandboxHandle(value: unknown): value is RawSandboxHandle {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  for (const name of HANDLE_METHODS) {
    const method: unknown = Reflect.get(value, name);
    if (method !== undefined && typeof method !== "function") {
      return false;
    }
  }
  return (
    typeof Reflect.get(value, "id") === "string"
    && isCommandRunner(Reflect.get(value, "commands"))
    && isFilesApi(Reflect.get(value, "files"))
  );
}

function assertSandbox(value: unknown): asserts value is RawSandboxHandle {
  if (!isRawSandboxHandle(value)) {
    throw new SandboxError("the sandbox SDK returned a sandbox without an id and a command runner");
  }
}

/** A command's options from either spelling of each: `timeout`, `working_directory`, and `env` included. */
export function commandOptions(opts: CommandRunOptions | undefined): CommandOptions {
  const options: CommandOptions = {};
  if (opts === undefined) {
    return options;
  }
  const timeout = opts.timeoutSeconds ?? opts.timeout;
  if (timeout !== undefined) {
    options.timeoutSeconds = timeout;
  }
  const workingDirectory = opts.workingDirectory ?? opts.working_directory;
  if (workingDirectory !== undefined) {
    options.workingDirectory = workingDirectory;
  }
  if (opts.background !== undefined) {
    options.background = opts.background;
  }
  const envs = opts.envs ?? opts.env;
  if (envs !== undefined) {
    options.envs = envs;
  }
  return options;
}

/** The exit code a command's result reports, under either spelling; undefined when it reports none. */
export function exitCodeOf(result: CommandResult | null | undefined): number | undefined {
  return result?.exit_code ?? result?.exitCode ?? undefined;
}

/** What a command printed, its lines joined and trimmed. */
export function stdoutOf(result: CommandResult | null | undefined): string {
  const messages = result?.logs?.stdout ?? [];
  return messages.map((item) => item.text ?? "").join("\n").trim();
}

/** What a command printed on stderr, its lines joined and trimmed. */
export function stderrOf(result: CommandResult | null | undefined): string {
  const messages = result?.logs?.stderr ?? [];
  return messages.map((item) => item.text ?? "").join("\n").trim();
}

/** The headers a request to the endpoint carries, from whichever builder it has, else its own. */
export function endpointHeaders(endpoint: SandboxEndpoint, config: ConnectionConfig): Record<string, string> {
  const build = endpoint.build_request_headers ?? endpoint.buildRequestHeaders;
  return build ? build(config) : (endpoint.headers ?? {});
}

function listerOf(manager: SandboxManagerHandle): (filter: SandboxFilter) => Promise<ListMatches> {
  const list = manager.listSandboxInfos ?? manager.list_sandbox_infos;
  if (!list) {
    throw new SandboxError("sandbox manager cannot list sandboxes");
  }
  return (filter) => list.call(manager, filter);
}

/** What a caller of `listSandboxes` asks for: the sandboxes in these states that carry these labels. */
export type SandboxMatch = Pick<SandboxFilter, "states" | "metadata">;

/** How many sandboxes `listSandboxes` asks for at a time. */
const LIST_PAGE_SIZE = 100;

/** How many sandboxes match in all, as a page says it; undefined when it does not. */
function totalOf({ pagination }: ListMatches): number | undefined {
  return pagination?.totalItems ?? pagination?.total_items;
}

/** Whether a page says another follows it. */
function hasPageAfter({ pagination }: ListMatches): boolean {
  return pagination?.hasNextPage ?? pagination?.has_next_page ?? false;
}

/**
 * The page to read after `page`, null once the list is read. `fell` is by how much the total fell
 * since the page read before: a sandbox moved at most that many places towards the start.
 */
function pageAfter(page: number, fell: number, hasNext: boolean): number | null {
  if (fell > 0 && page > 1) {
    return Math.max(1, page - Math.ceil(fell / LIST_PAGE_SIZE));
  }
  return hasNext ? page + 1 : null;
}

/**
 * Every sandbox the manager lists for `match`, each once, under whichever spelling its answers
 * use; one removed meanwhile may still be among them. The server makes the list anew for each
 * page, the newest first. A creation between two pages moves sandboxes onto a later page, where
 * they are listed again. A removal moves them onto an earlier one, already read, and the total
 * falls by at least as many places as any of them moved: the list is read again from that far
 * back. A server that gives no total can leave out a sandbox a removal moved.
 */
export async function listSandboxes(manager: SandboxManagerHandle, match: SandboxMatch): Promise<SandboxInfo[]> {
  const list = listerOf(manager);
  const listed = new Map<string, SandboxInfo>();
  let total = 0;
  let page: number | null = 1;
  while (page !== null) {
    const matches = await list({ ...match, page, pageSize: LIST_PAGE_SIZE });
    for (const info of matches.sandbox_infos ?? matches.sandboxInfos ?? matches.items ?? []) {
      listed.set(info.id, info);
    }
    const matching = totalOf(matches) ?? total;
    page = pageAfter(page, total - matching, hasPageAfter(matches));
    total = matching;
  }
  return [...listed.values()];
}

/** Kills one sandbox through the manager, under whichever spelling its method uses. */
export async function killSandbox(manager: SandboxManagerHandle, id: string): Promise<void> {
  const kill = manager.killSandbox ?? manager.kill_sandbox;
  if (!kill) {
    throw new SandboxError("sandbox manager cannot kill sandboxes");
  }
  await kill.call(manager, id);
}

/** The header a delete names, as JSON, the labels the sandbox must carry in. */
const IF_LABELS_HEADER = "X-Sandbox-If-Labels";

/** The labels a delete expects of a sandbox, null for one it must not carry. */
export type ExpectedLabels = Record<string, string | null>;

/** The connection through which a delete removes a sandbox only while its container carries `labels`: the server compares and removes one same container. */
export function connectionExpecting(config: ConnectionConfig, labels: ExpectedLabels): ConnectionConfig {
  return { ...config, headers: { ...config.headers, [IF_LABELS_HEADER]: JSON.stringify(labels) } };
}

function connectionOf(options: SandboxConnectOptions): ConnectionConfig | undefined {
  return options.connectionConfig ?? options.connection_config;
}

/** A mount as the SDK takes it, from either spelling of where it is mounted and whether read-only. */
function rawVolume(volume: SandboxVolume): RawVolume {
  const mountPath = volume.mountPath ?? volume.mount_path;
  if (mountPath === undefined) {
    throw new SandboxError(`sandbox volume ${volume.name} names no mount path`);
  }
  return { name: volume.name, host: volume.host, mountPath, readOnly: volume.readOnly ?? volume.read_only ?? false };
}

/** The extensions as the server takes them, each one the caller gave under its key. */
function rawExtensions(extensions: SandboxExtensions): RawExtensions {
  const raw: RawExtensions = {};
  if (extensions.sandboxId !== undefined) {
    raw["opensandbox.extensions.sandbox-id"] = extensions.sandboxId;
  }
  if (extensions.pool !== undefined) {
    raw["opensandbox.extensions.resource-pool"] = extensions.pool.name;
    raw["opensandbox.extensions.resource-pool-cpu-millis"] = String(Math.round(extensions.pool.cpu * 1000));
    raw["opensandbox.extensions.resource-pool-memory-mib"] = String(extensions.pool.memoryMib);
    raw["opensandbox.extensions.resource-pool-pids"] = String(extensions.pool.maxProcesses);
  }
  return raw;
}

/** An error the SDK throws for a call the server refused, with the server's code. */
const ServerRefusal = Type.Object({ error: Type.Object({ code: Type.String() }) });

/**
 * Creates a sandbox. A refusal of the identity it names throws `SandboxTakenError`, one of its
 * pool `SandboxPoolError`; no container is created then.
 */
async function createRaw(raw: SandboxSdk, options: RawCreateOptions): Promise<unknown> {
  try {
    return await raw.Sandbox.create(options);
  } catch (error) {
    const extensions = options.extensions;
    const code = Value.Check(ServerRefusal, error) ? error.error.code : null;
    if (code === "DOCKER::SANDBOX_ALREADY_EXISTS") {
      throw new SandboxTakenError(extensions?.["opensandbox.extensions.sandbox-id"] ?? "");
    }
    if (code === "DOCKER::RESOURCE_POOL_FAILED") {
      throw new SandboxPoolError(options.metadata?.machine_id ?? "", errorMessage(error));
    }
    throw error;
  }
}

/** Deletes the sandbox; why the server did not, empty when it did. */
async function deleteRefusal(sandbox: RawSandboxHandle): Promise<string> {
  try {
    await (sandbox.destroy ?? sandbox.kill)?.call(sandbox);
    return "";
  } catch (error) {
    return errorMessage(error);
  }
}

/**
 * The sandbox just created, reached through `connection`. One that does not answer is deleted
 * through the connection it was created with, and the failure thrown.
 */
async function connectCreated(raw: SandboxSdk, created: RawSandboxHandle, connection: ConnectionConfig | undefined): Promise<unknown> {
  try {
    return await raw.Sandbox.connect({ sandboxId: created.id, connectionConfig: connection });
  } catch (error) {
    const kept = await deleteRefusal(created);
    if (kept) {
      writeLog("warn", `sandbox ${created.id} did not answer and was not deleted: ${kept}`, { operation: "sandbox.delete" });
    }
    throw error;
  } finally {
    await created.close?.();
  }
}

/** The hooks the SDK calls as a command runs: the start hook the handlers or the options name. */
function commandHandlers(
  opts: CommandRunOptions | undefined,
  handlers: CommandHandlers | undefined,
): CommandHandlers | undefined {
  const onInit = handlers?.onInit ?? handlers?.on_init ?? opts?.onInit ?? opts?.on_init;
  return onInit === undefined ? undefined : { onInit };
}

/** The lines as printed: the command daemon sends a line without its break, and an empty one as the break itself. */
function printedLines(lines: readonly OutputLine[] = []): OutputLine[] {
  return lines.map((line) => (line.text === "\n" ? { ...line, text: "" } : line));
}

function wrapCommands(commands: RawSandboxCommands): SandboxCommands {
  const wrapped: SandboxCommands = {
    run: async (command, opts, handlers) => {
      const result = await commands.run(endedBeforeDaemon(command), commandOptions(opts), commandHandlers(opts, handlers));
      return { ...result, logs: { stdout: printedLines(result.logs?.stdout), stderr: printedLines(result.logs?.stderr) } };
    },
  };
  if (commands.createSession) {
    const create = commands.createSession.bind(commands);
    wrapped.createSession = async (workingDirectory) =>
      create(workingDirectory === undefined ? undefined : { workingDirectory });
  }
  if (commands.runInSession) {
    wrapped.runInSession = commands.runInSession.bind(commands);
  }
  if (commands.deleteSession) {
    wrapped.deleteSession = commands.deleteSession.bind(commands);
  }
  if (commands.interrupt) {
    wrapped.interrupt = commands.interrupt.bind(commands);
  }
  if (commands.getCommandStatus) {
    wrapped.getCommandStatus = commands.getCommandStatus.bind(commands);
  }
  return wrapped;
}

function wrapFiles(files: SandboxFiles): SandboxFiles {
  const write = files.writeFiles ?? files.write_files;
  const move = files.moveFiles ?? files.move_files;
  const list = files.listDirectory ?? files.list_directory;
  const remove = files.deleteFiles ?? files.delete_files;
  const wrapped: SandboxFiles = {
    writeFiles: async (entries) => {
      if (!write) {
        throw new SandboxError("sandbox files API cannot write");
      }
      await write.call(files, entries);
    },
    moveFiles: async (entries) => {
      if (!move) {
        throw new SandboxError("sandbox files API cannot move");
      }
      await move.call(files, entries);
    },
    deleteFiles: async (paths) => {
      if (!remove) {
        throw new SandboxError("sandbox files API cannot delete");
      }
      await remove.call(files, paths);
    },
  };
  if (list) {
    wrapped.listDirectory = async (entry) => list.call(files, entry);
  }
  wrapped.write_files = wrapped.writeFiles;
  wrapped.move_files = wrapped.moveFiles;
  wrapped.delete_files = wrapped.deleteFiles;
  if (wrapped.listDirectory) {
    wrapped.list_directory = wrapped.listDirectory;
  }
  return wrapped;
}

/** The SDK's sandbox as the application holds it; a request to its endpoints carries its connection's headers. */
function wrapHandle(sandbox: RawSandboxHandle, connection: ConnectionConfig | undefined): SandboxHandle {
  const handle: SandboxHandle = {
    id: sandbox.id,
    commands: wrapCommands(sandbox.commands),
  };
  if (sandbox.files) {
    handle.files = wrapFiles(sandbox.files);
  }
  if (sandbox.getEndpoint) {
    handle.getEndpoint = async (port: number) => {
      const endpoint = await sandbox.getEndpoint!(port);
      const headers = () => ({ ...connection?.headers, ...endpoint.headers });
      return {
        ...endpoint,
        build_request_headers: headers,
        buildRequestHeaders: headers,
      };
    };
  }
  if (sandbox.close) {
    handle.close = sandbox.close.bind(sandbox);
  }
  const destroy = sandbox.destroy ?? sandbox.kill;
  if (destroy) {
    handle.destroy = destroy.bind(sandbox);
  }
  return handle;
}

function wrapManager(manager: SandboxManagerHandle): SandboxManagerHandle {
  const getInfo = manager.getSandboxInfo;
  const list = async (filter: SandboxFilter): Promise<ListMatches> =>
    listerOf(manager)({ ...filter, pageSize: filter.pageSize ?? filter.page_size ?? 100 });
  const kill = async (id: string): Promise<void> => killSandbox(manager, id);
  const wrapped: SandboxManagerHandle = {
    listSandboxInfos: list,
    killSandbox: kill,
    list_sandbox_infos: list,
    kill_sandbox: kill,
  };
  if (manager.close) {
    wrapped.close = manager.close.bind(manager);
  }
  if (getInfo) {
    wrapped.getSandboxInfo = async (id: string) => {
      const info = await getInfo.call(manager, id);
      const created = info.created_at ?? info.createdAt;
      const mapped: SandboxInfo = { ...info, expires_at: info.expires_at ?? info.expiresAt ?? null };
      if (created !== undefined) {
        mapped.created_at = created;
      }
      return mapped;
    };
  }
  return wrapped;
}

export function wrapOpenSandbox(raw: SandboxSdk): OpenSandboxModule {
  return {
    SandboxManager: {
      async create(config: ConnectionConfig) {
        const manager = await raw.SandboxManager.create({ connectionConfig: config });
        if (!isSandboxManagerHandle(manager)) {
          throw new SandboxError("the sandbox SDK returned a manager that is not an object of methods");
        }
        return wrapManager(manager);
      },
    },
    Sandbox: {
      async create(image: string, options: SandboxCreateOptions) {
        const connection = connectionOf(options);
        // What deletes the sandbox names its labels. No request to a server in it does: they go
        // through the connection it is reached with once created.
        const deleting = connection && connectionExpecting(connection, options.metadata ?? {});
        const created = await createRaw(raw, {
          image,
          timeoutSeconds: options.timeoutSeconds === undefined ? options.timeout : options.timeoutSeconds,
          env: options.env,
          metadata: options.metadata,
          resource: options.resource,
          volumes: options.volumes?.map(rawVolume),
          entrypoint: options.entrypoint,
          extensions: options.extensions && rawExtensions(options.extensions),
          skipHealthCheck: true,
          connectionConfig: deleting,
        });
        assertSandbox(created);
        const connected = await connectCreated(raw, created, connection);
        assertSandbox(connected);
        return wrapHandle(connected, connection);
      },
      async connect(id: string, options: SandboxConnectOptions) {
        const connected = await raw.Sandbox.connect({
          sandboxId: id,
          connectionConfig: connectionOf(options),
        });
        assertSandbox(connected);
        return wrapHandle(connected, connectionOf(options));
      },
    },
  };
}

/** The SDK module: `OPENSANDBOX_SDK_MODULE` or the package, else the package's source when it is not built. */
async function importOpenSandbox(): Promise<unknown> {
  const specifier = process.env.OPENSANDBOX_SDK_MODULE ?? "@alibaba-group/opensandbox";
  try {
    return await import(specifier);
  } catch (error) {
    const src = path.join(
      orchestratorRoot(import.meta.url),
      "node_modules/@alibaba-group/opensandbox/src/index.ts",
    );
    if (existsSync(src)) {
      return await import(pathToFileURL(src).href);
    }
    throw error;
  }
}

/** The SDK, wrapped; a module that does not export the calls made of it throws `SandboxError`. */
export async function openSandboxSdk(): Promise<OpenSandboxModule> {
  const loaded = await importOpenSandbox();
  if (!isSandboxSdk(loaded)) {
    throw new SandboxError("the sandbox SDK module does not export SandboxManager.create, Sandbox.create and Sandbox.connect");
  }
  return wrapOpenSandbox(loaded);
}
