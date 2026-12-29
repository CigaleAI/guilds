import type { CleanupTarget } from "../db/machine-cleanup.js";
import { type InstanceId } from "../lib/instance-ids.js";
import type { Queryable } from "../db/pg.js";
import { SandboxError } from "./sdk.js";
import { chmod, copyFile, cp, lstat, mkdir, readdir, readlink, realpath, rename, rm, symlink } from "node:fs/promises";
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

/** All operations address a single machine on one generation of its worker, a home by its instance. */
export type MachineWorkspace = {
  identity: WorkerIdentity;
  prepare(instanceId: InstanceId, browser: boolean): Promise<void>;
  files(instanceId: InstanceId): WorkspaceDir;
  hasHome(instanceId: InstanceId): Promise<boolean>;
  move(instanceId: InstanceId, destination: string): Promise<boolean>;
  remove(instanceId: InstanceId): Promise<void>;
  removeMachine(): Promise<void>;
  snapshot(snapshotId: string): Promise<void>;
  /**
   * Replaces each entry, a folder at a path relative to a home, of the destination instance's home with a copy
   * of the source's, both on this machine of this worker. Each copy is staged beside its
   * destination and swapped in, so a failure leaves the destination as it was. A provider without
   * it cannot copy logins between instances.
   */
  copyBetween?(source: InstanceId, destination: InstanceId, entries: readonly string[]): Promise<void>;
};

/** Files a running Chrome keeps for itself, never copied into another profile. */
const RUNTIME_FILES: ReadonlySet<string> = new Set([
  "SingletonLock", "SingletonSocket", "SingletonCookie", "DevToolsActivePort", "lockfile",
]);

/** A path relative to a home, inside it. */
function entryPath(home: string, entry: string): string {
  const normal = path.normalize(entry);
  if (!entry || path.isAbsolute(normal) || normal === "." || normal.split(path.sep).includes("..")) {
    throw new SandboxError("invalid home entry");
  }
  return path.join(home, normal);
}

/** Whether `target` is `root` or under it; a name like `..cache` is a child, not a step up. */
function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  if (path.isAbsolute(relative)) return false;
  return relative.split(path.sep)[0] !== "..";
}

/** Where `link` finally resolves, through every link on the way; null when it resolves nowhere. */
async function resolved(link: string): Promise<string | null> {
  return realpath(link).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ELOOP" && error.code !== "ENOTDIR") throw error;
    return null;
  });
}

/** Whether `link`, followed through every link on the way, ends on something inside `home`. */
async function resolvesInside(link: string, home: string): Promise<boolean> {
  const target = await resolved(link);
  return target !== null && inside(await realpath(home), target);
}

/**
 * Copies `source` to `target`, files at mode 600 and folders at 700. A link is copied as a link
 * only when it is relative, stays inside `root`, and ends on something there through every link on
 * the way; any other refuses the copy. An absolute link would still point into `root` from the
 * copy. Each link copied is added to `links`, to be checked again where the copy lands. Sockets,
 * pipes, and a browser's runtime files are left out.
 */
async function copyTree(source: string, target: string, root: string, links: string[]): Promise<void> {
  const stat = await lstat(source);
  if (stat.isSymbolicLink()) {
    const link = await readlink(source);
    if (path.isAbsolute(link) || !inside(root, path.resolve(path.dirname(source), link)) || !(await resolvesInside(source, root))) {
      throw new SandboxError("a link leaves the home");
    }
    await symlink(link, target);
    links.push(target);
  } else if (stat.isDirectory()) {
    await mkdir(target, { mode: 0o700 });
    for (const name of await readdir(source)) {
      if (!RUNTIME_FILES.has(name)) await copyTree(path.join(source, name), path.join(target, name), root, links);
    }
  } else if (stat.isFile()) {
    await copyFile(source, target);
    await chmod(target, 0o600);
  }
}

/** Where a copy stages an entry and puts the destination's own aside: hidden beside it. */
function besides(destination: string) {
  // Hidden, so a home's listing never shows a copy under way.
  const name = path.basename(destination).replace(/^\.?/, ".");
  return {
    stage: path.join(path.dirname(destination), `${name}.copying`),
    replaced: path.join(path.dirname(destination), `${name}.replaced`),
  };
}

/** Whether a real folder, not a link to one, is at `dir`. */
async function realFolder(dir: string): Promise<boolean> {
  const stat = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return null;
  });
  return stat?.isDirectory() ?? false;
}

/** Whether `dir` is a real folder with nothing in it. */
async function emptyFolder(dir: string): Promise<boolean> {
  return await realFolder(dir) && (await readdir(dir)).length === 0;
}

/**
 * Settles what a copy cut off left beside `destination`, before anything uses or replaces it. Cut
 * off between its two renames, the destination's own entry is aside and the destination missing,
 * or an empty folder made since: the entry is put back. Cut off after the swap, the entry aside is
 * the old one, dropped. A partial staged copy is dropped. A copy only ever swaps a folder in: with
 * anything else at the destination, a file or a link, neither is dropped, and what uses the entry
 * refuses it.
 */
async function recoverAside(destination: string): Promise<void> {
  const { stage, replaced } = besides(destination);
  await rm(stage, { recursive: true, force: true });
  if (!(await present(replaced))) return;
  if (await present(destination)) {
    if (!(await realFolder(destination))) return;
    if (!(await emptyFolder(destination))) {
      await rm(replaced, { recursive: true, force: true });
      return;
    }
    await rm(destination, { recursive: true, force: true });
  }
  await rename(replaced, destination);
}

/** The two homes of a copy between instances. */
type CopyHomes = { from: string; to: string };

/**
 * The tree a copy leaves once swapped in: the destination home, with the staged copy in place of
 * the entry and nothing of the entry it replaces.
 */
type FinalTree = { home: string; entry: string; stage: string; replaced: string };

/** How many links one resolution follows before it counts as a loop, as the kernel does. */
const MAX_LINKS = 40;

/** One link's resolution through the final tree, counting the links it follows. */
type Walk = { tree: FinalTree; hops: number };

/** Where `file`, a path of the final tree, is on disk now; null for what the swap leaves out. */
function onDisk(tree: FinalTree, file: string): string | null {
  if (inside(tree.entry, file)) return path.join(tree.stage, path.relative(tree.entry, file));
  if (inside(tree.stage, file) || inside(tree.replaced, file)) return null;
  return file;
}

/** What is at `file` of the final tree, without following it; null when nothing is. */
async function lstatFinal(tree: FinalTree, file: string) {
  const disk = onDisk(tree, file);
  if (disk === null) return null;
  return lstat(disk).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return null;
  });
}

/** `file` of the final tree with its last part followed if a link; null when it leads nowhere or out. */
async function settle(walk: Walk, file: string): Promise<string | null> {
  const disk = onDisk(walk.tree, file);
  const stat = await lstatFinal(walk.tree, file);
  if (disk === null || stat === null) return null;
  if (!stat.isSymbolicLink()) return file;
  walk.hops += 1;
  if (walk.hops > MAX_LINKS) return null;
  return follow(walk, path.dirname(file), await readlink(disk));
}

/** Whether `file` of the final tree is a folder. */
async function folderFinal(tree: FinalTree, file: string): Promise<boolean> {
  return (await lstatFinal(tree, file))?.isDirectory() ?? false;
}

/**
 * Where `target`, a link's text read in the folder `from` of the final tree, ends there, following
 * each part as the kernel would. Null when it is absolute, resolves nowhere, loops, or steps out
 * of the home at any point on the way, even to come back.
 */
async function follow(walk: Walk, from: string, target: string): Promise<string | null> {
  if (path.isAbsolute(target)) return null;
  // A trailing `/` or `/.` asks for a folder, as it does of the kernel.
  const folder = /(^|\/)\.?$/.test(target);
  const parts = target.split(path.sep).filter((part) => part !== "" && part !== ".");
  let current = from;
  for (const [index, part] of parts.entries()) {
    const next = part === ".." ? path.dirname(current) : path.join(current, part);
    if (!inside(walk.tree.home, next)) return null;
    const reached = part === ".." ? next : await settle(walk, next);
    if (reached === null) return null;
    if (index < parts.length - 1 && !(await folderFinal(walk.tree, reached))) return null;
    current = reached;
  }
  if (folder && !(await folderFinal(walk.tree, current))) return null;
  return current;
}

/**
 * Copies `source` from the home `from` to `stage` in the home `to`. Each copied link must also end
 * inside `to` once the copy is swapped in: it is followed through the destination home with the
 * staged copy in place of `destination`, never through the entry the copy replaces.
 */
async function stageCopy(source: string, destination: string, homes: CopyHomes): Promise<void> {
  const { stage, replaced } = besides(destination);
  const links: string[] = [];
  await copyTree(source, stage, homes.from, links);
  const tree = { home: homes.to, entry: destination, stage, replaced };
  for (const link of links) {
    const landed = path.join(destination, path.relative(stage, link));
    if ((await settle({ tree, hops: 0 }, landed)) === null) throw new SandboxError("a link leaves the home");
  }
}

/** Copies one entry beside its destination, then swaps it in; the destination is as it was on failure. */
async function swapIn(from: string, to: string, entry: string): Promise<void> {
  const source = entryPath(from, entry);
  const destination = entryPath(to, entry);
  const { stage, replaced } = besides(destination);
  // A copy cut off on the source left its own entry aside: back in place before it is read.
  await recoverAside(source);
  if (!(await present(source))) throw new SandboxError(`${entry} is missing on the source instance`);
  // A file, or a link even to a folder, would replace the destination's profile with no profile.
  if (!(await realFolder(source))) throw new SandboxError(`${entry} is not a folder on the source instance`);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  await recoverAside(destination);
  try {
    await stageCopy(source, destination, { from, to });
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
  const existed = await present(destination);
  if (existed) await rename(destination, replaced);
  try {
    await rename(stage, destination);
  } catch (error) {
    if (existed) await rename(replaced, destination);
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
  await rm(replaced, { recursive: true, force: true });
}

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

/** Whether anything, a link included, is at `file`. */
async function present(file: string): Promise<boolean> {
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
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

  files(instanceId: InstanceId): WorkspaceDir {
    return child(this.machine, instanceId);
  }

  async prepare(instanceId: InstanceId, browser: boolean): Promise<void> {
    await ensure(this.machine);
    const home = child(this.machine, instanceId);
    await ensure(home);
    await ensure(child(home, SCRIPTS_DIR));
    if (!browser) return;
    const profile = child(home, BROWSER_PROFILE);
    // A copy cut off on this home left its own profile aside: back in place before a browser uses it.
    await recoverAside(profile);
    await ensure(profile);
  }

  async hasHome(instanceId: InstanceId): Promise<boolean> {
    return await directory(this.machine) && await directory(child(this.machine, instanceId));
  }

  async move(instanceId: InstanceId, destination: string): Promise<boolean> {
    if (!(await this.hasHome(instanceId))) return false;
    const target = child(this.root, destination);
    await ensure(target);
    const home = child(target, instanceId);
    if (await directory(home)) throw new SandboxError("destination home already exists");
    await rename(child(this.machine, instanceId), home);
    return true;
  }

  async remove(instanceId: InstanceId): Promise<void> {
    if (await directory(this.machine)) await rm(child(this.machine, instanceId), { recursive: true, force: true });
  }

  async removeMachine(): Promise<void> {
    await rm(this.machine, { recursive: true, force: true });
  }

  async copyBetween(source: InstanceId, destination: InstanceId, entries: readonly string[]): Promise<void> {
    const from = child(this.machine, source);
    const to = child(this.machine, destination);
    if (source === destination) throw new SandboxError("an instance does not copy from itself");
    if (!(await this.hasHome(source)) || !(await directory(to))) throw new SandboxError("instance home missing");
    for (const entry of entries) {
      await swapIn(from, to, entry);
    }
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
