import type { CleanupTarget } from "../db/machine-cleanup.js";
import { type InstanceId } from "../lib/instance-ids.js";
import type { Queryable } from "../db/pg.js";
import { SandboxError } from "./sdk.js";
import { cp, lstat, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  agentDisplayPath, readAgentFile, readAgentFolder, writeAgentFile,
  AgentFiles, type WorkspaceDir,
} from "../lib/agent-file.js";
import { SCRIPTS_DIR } from "../scripts/validation.js";
import { BROWSER_PROFILE } from "./index.js";

/** A volume is stable across worker restarts. A replacement gets a new generation. */
export type WorkerIdentity = { hostId: string; generation: string; volume: string };

export type WorkerCleanup = {
  capture(db: Queryable, orgId: string, machineId: string): Promise<WorkerIdentity>;
  destroy(target: CleanupTarget): Promise<void>;
};

export function sameWorker(a: WorkerIdentity, b: WorkerIdentity): boolean {
  return a.hostId === b.hostId && a.generation === b.generation && a.volume === b.volume;
}

/** All operations address a single machine on one generation of its worker. */
export type MachineWorkspace = {
  identity: WorkerIdentity;
  prepare(agentId: string, browser: boolean): Promise<void>;
  files(agentId: string): WorkspaceDir;
  hasHome(agentId: string): Promise<boolean>;
  move(agentId: string, destination: string): Promise<boolean>;
  remove(agentId: string): Promise<void>;
  removeMachine(): Promise<void>;
  snapshot(snapshotId: string): Promise<void>;
};

function child(root: string, id: string): string {
  if (!id || id === "." || id === ".." || /[\\/\0]/.test(id)) throw new SandboxError("invalid workspace identifier");
  return path.join(root, id);
}

async function directory(dir: string): Promise<boolean> {
  const stat = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (stat && !stat.isDirectory()) throw new SandboxError("workspace must be a directory");
  return stat !== null;
}

async function ensure(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await directory(dir);
}

/** Worker-side file operations preserve the checked file API and hide physical paths. */
export function workerFiles(home: string, instanceId: InstanceId): AgentFiles {
  return new AgentFiles(instanceId, {
    async read(file, limit) {
      const row = await readAgentFile(home, file, limit);
      return { ...row, path: agentDisplayPath(home, row.path) };
    },
    async folder(folder, count, limit) {
      const row = await readAgentFolder(home, folder, count, limit);
      return { ...row, path: agentDisplayPath(home, row.path) };
    },
    async remove(file, limit) {
      const row = await readAgentFile(home, file, limit);
      await rm(row.path, { force: true });
    },
    async write(file, bytes) {
      return agentDisplayPath(home, await writeAgentFile(home, file, bytes));
    },
  });
}

/** Filesystem adapter for a machine mounted on this process's host. */
export class MountedWorkspace implements MachineWorkspace {
  readonly identity: WorkerIdentity;
  private readonly machine: string;

  constructor(private readonly root: string, private readonly machineId: string, identity?: WorkerIdentity) {
    this.identity = identity ?? { hostId: "local", generation: "local", volume: path.resolve(root) };
    this.machine = child(root, machineId);
  }

  files(agentId: string): WorkspaceDir {
    return child(this.machine, agentId);
  }

  async prepare(agentId: string, browser: boolean): Promise<void> {
    await ensure(this.machine);
    const home = child(this.machine, agentId);
    await ensure(home);
    await ensure(child(home, SCRIPTS_DIR));
    if (browser) await ensure(child(home, BROWSER_PROFILE));
  }

  async hasHome(agentId: string): Promise<boolean> {
    return await directory(this.machine) && await directory(child(this.machine, agentId));
  }

  async move(agentId: string, destination: string): Promise<boolean> {
    if (!(await this.hasHome(agentId))) return false;
    const target = child(this.root, destination);
    await ensure(target);
    const home = child(target, agentId);
    if (await directory(home)) throw new SandboxError("destination home already exists");
    await rename(child(this.machine, agentId), home);
    return true;
  }

  async remove(agentId: string): Promise<void> {
    if (await directory(this.machine)) await rm(child(this.machine, agentId), { recursive: true, force: true });
  }

  async removeMachine(): Promise<void> {
    await rm(this.machine, { recursive: true, force: true });
  }

  async snapshot(snapshotId: string): Promise<void> {
    if (!(await directory(this.machine))) throw new SandboxError("machine workspace missing");
    const snapshots = child(this.root, ".snapshots");
    await ensure(snapshots);
    const parent = child(snapshots, this.machineId);
    await ensure(parent);
    const target = child(parent, snapshotId);
    if (await directory(target)) throw new SandboxError("snapshot already exists");
    await cp(this.machine, target, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
  }
}
