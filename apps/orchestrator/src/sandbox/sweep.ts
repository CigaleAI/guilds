import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

export type SweepArgs = {
  ageDays: number;
  apply: boolean;
};

/** A folder no live machine or agent owns: a machine's directory, or an agent's home in one. */
export type SweepEntry = {
  path: string;
  machineId: string;
  /** The agent whose home this is; null for a whole machine directory. */
  agentId: string | null;
  ageDays: number;
};

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** A folder a machine's directory keeps: its machine and its name there. */
export type KeptFolder = { machineId: string; folder: string };

/**
 * The folders each machine's directory keeps, from `protectedHomes()`: every machine listed, even
 * with no folder, and every owned folder under its machine. The sweep reads nothing else.
 */
export function keptFolders(machineIds: readonly string[], homes: readonly KeptFolder[]): Map<string, Set<string>> {
  const kept = new Map<string, Set<string>>(machineIds.map((id) => [id, new Set<string>()]));
  for (const home of homes) {
    const folders = kept.get(home.machineId) ?? new Set<string>();
    folders.add(home.folder);
    kept.set(home.machineId, folders);
  }
  return kept;
}

/** Arguments the sweep does not take; the message is its usage line. */
export class SweepUsageError extends Error {
  constructor() {
    super("usage: sweep-workspaces.ts --age-days N [--apply]");
    this.name = "SweepUsageError";
  }
}

export function parseSweepArgs(argv: string[]): SweepArgs {
  let ageDays: number | undefined;
  let apply = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--apply") {
      apply = true;
      continue;
    }
    if (arg === "--age-days") {
      const raw = argv[index + 1];
      index += 1;
      const parsed = raw ? Number(raw) : Number.NaN;
      if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
        throw new SweepUsageError();
      }
      ageDays = parsed;
      continue;
    }
    throw new SweepUsageError();
  }
  if (ageDays === undefined) {
    throw new SweepUsageError();
  }
  return { ageDays, apply };
}

/**
 * The folders under the workspace root, laid out `<machine id>/<agent id>`, that no live machine or
 * agent owns and that nothing changed for `ageDays`: a directory whose machine is gone, and an
 * agent's home in a live machine's directory that the agent no longer sits on. A folder at the
 * root named for a live agent is its home before the boot step moves it into its machine, and
 * stays.
 */
export function planWorkspaceSweep(
  workspaceRoot: string,
  machines: Map<string, Set<string>>,
  ageDays: number,
  now = new Date(),
): SweepEntry[] {
  if (!existsSync(workspaceRoot) || !statSync(workspaceRoot).isDirectory()) {
    return [];
  }
  const cutoff = now.getTime() - ageDays * MS_PER_DAY;
  const entries = orphanedFolders(workspaceRoot, machines).flatMap((folder): SweepEntry[] => {
    const stat = statSync(folder.path);
    if (!stat.isDirectory() || stat.mtimeMs > cutoff) {
      return [];
    }
    return [{ ...folder, ageDays: Math.floor((now.getTime() - stat.mtimeMs) / MS_PER_DAY) }];
  });
  return entries.sort((left, right) => (left.path < right.path ? -1 : 1));
}

/** A folder no live machine or agent owns, whatever its age. */
type OrphanedFolder = Omit<SweepEntry, "ageDays">;

/**
 * The entries under the workspace root that no live machine or agent owns: an entry whose machine
 * is gone, unless it is named for a live agent, and an entry in a live machine's directory whose
 * agent no longer sits on it.
 */
function orphanedFolders(workspaceRoot: string, machines: Map<string, Set<string>>): OrphanedFolder[] {
  const liveAgents = new Set([...machines.values()].flatMap((agents) => [...agents]));
  const folders: OrphanedFolder[] = [];
  for (const machineId of readdirSync(workspaceRoot)) {
    if (machineId === ".snapshots") continue;
    const machineDir = path.join(workspaceRoot, machineId);
    const agents = machines.get(machineId);
    if (agents === undefined) {
      if (!liveAgents.has(machineId)) {
        folders.push({ path: machineDir, machineId, agentId: null });
      }
      continue;
    }
    if (!statSync(machineDir).isDirectory()) {
      continue;
    }
    for (const agentId of readdirSync(machineDir)) {
      if (!agents.has(agentId)) {
        folders.push({ path: path.join(machineDir, agentId), machineId, agentId });
      }
    }
  }
  return folders;
}

export function applyWorkspaceSweep(entries: SweepEntry[]): string[] {
  const removed: string[] = [];
  for (const entry of entries) {
    rmSync(entry.path, { recursive: true, force: true });
    removed.push(entry.path);
  }
  return removed;
}
