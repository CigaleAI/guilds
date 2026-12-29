/**
 * The memory of an instance's container, as the container's own cgroup tells it: whether the
 * kernel ended a process in it for memory, and whose limit it did so for. It is read by a command
 * in the container, so it needs nothing of the host the container is on.
 */
import { SandboxError, stdoutOf, type SandboxHandle } from "./sdk.js";

/** What a container's cgroup counts of its memory since the container was created. */
export type ContainerMemory = {
  /** The processes the kernel ended in the container for memory, whichever limit was reached. */
  kills: number;
  /** How often the container could take no more memory because of its own ceiling. */
  ceilingHits: number;
  ceilingMib: number;
  /** The most memory it held, the files it cached included; null on a kernel that does not keep it. */
  peakMib: number | null;
};

const READ_SECONDS = 10;
const BYTES_PER_MIB = 1024 * 1024;

/** Prints the container's memory events, then its ceiling and its peak in bytes, each on a line after its name. */
const READ_MEMORY =
  "cd /sys/fs/cgroup && cat memory.events && echo \"ceiling $(cat memory.max)\" && echo \"peak $(cat memory.peak 2>/dev/null)\"";

/** The whole number on the line `name` starts; null when there is none. */
function numberOf(printed: string, name: string): number | null {
  const line = new RegExp(`^${name} (\\d+)\\s*$`, "m").exec(printed);
  return line === null ? null : Number(line[1]);
}

/** The memory a container printed for `READ_MEMORY`; null when it printed no counts or no ceiling. */
export function parseContainerMemory(printed: string): ContainerMemory | null {
  const kills = numberOf(printed, "oom_kill");
  const ceilingHits = numberOf(printed, "oom");
  const ceiling = numberOf(printed, "ceiling");
  if (kills === null || ceilingHits === null || ceiling === null) {
    return null;
  }
  const peak = numberOf(printed, "peak");
  return {
    kills,
    ceilingHits,
    ceilingMib: Math.round(ceiling / BYTES_PER_MIB),
    peakMib: peak === null ? null : Math.round(peak / BYTES_PER_MIB),
  };
}

/** Reads the container's memory; throws `SandboxError` when the container does not tell it. */
export async function readContainerMemory(sandbox: SandboxHandle): Promise<ContainerMemory> {
  const memory = parseContainerMemory(stdoutOf(await sandbox.commands.run(READ_MEMORY, { timeoutSeconds: READ_SECONDS })));
  if (memory === null) {
    throw new SandboxError(`container ${sandbox.id} does not tell its memory use`);
  }
  return memory;
}

/**
 * Whether a container that had a process ended reached its own ceiling; its pool's limit was the
 * cause otherwise. The kernel counts a hit at the limit that was reached alone. The peak does not
 * tell the two apart: files a container cached bring it to its ceiling and are given up on demand.
 */
export function reachedOwnCeiling(memory: Pick<ContainerMemory, "ceilingHits">): boolean {
  return memory.ceilingHits > 0;
}
