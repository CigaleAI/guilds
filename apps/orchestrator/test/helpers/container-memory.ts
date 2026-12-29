import type { ContainerMemory } from "../../src/sandbox/memory.js";

/** What a container answers when asked for its memory, as a cgroup v2 host's files read. */
export function memoryReport({ kills, ceilingHits, ceilingMib, peakMib }: ContainerMemory) {
  const events = ["low 0", "high 0", `max ${ceilingHits}`, `oom ${ceilingHits}`, `oom_kill ${kills}`, "oom_group_kill 0"];
  const sizes = [`ceiling ${ceilingMib * 1024 * 1024}`, `peak ${peakMib === null ? "" : peakMib * 1024 * 1024}`];
  return { exit_code: 0, logs: { stdout: [...events, ...sizes].map((text) => ({ text })), stderr: [] } };
}
