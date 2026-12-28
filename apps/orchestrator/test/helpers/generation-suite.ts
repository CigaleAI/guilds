import { operatorActor } from "../../src/artifacts/actors.js";
import * as generationMod from "../../src/generation/index.js";
import { generationLive } from "../../src/generation/completion.js";
import { sleep } from "../../src/lib/event.js";

const live = generationLive;
const originalStream = live.streamCompletion;
const originalCount = live.countInputTokens;
const originalGrace = live.cancelGraceMs;
const originalShutdown = live.shutdownTimeoutMs;

export const HOME = "/home/a_1";

export function restoreBindings(): void {
  live.streamCompletion = originalStream;
  live.countInputTokens = originalCount;
  live.cancelGraceMs = originalGrace;
  live.shutdownTimeoutMs = originalShutdown;
}

export function withoutWorkspaceMeasure(commands: unknown): string[] {
  return (commands as string[]).filter((command) => !command.includes("guilds-code"));
}

export function workspaceMeasureCount(commands: unknown): number {
  return (commands as string[]).filter((command) => command.includes("guilds-code")).length;
}

/** Waits until the run's generation ends. The first count of a process starts the token counter's worker, which the deadline leaves room for. */
export async function waitTask(
  loop: generationMod.GenerationLoop,
  runId: string,
  timeoutMs = 10_000,
): Promise<void> {
  const task = loop.generations.task(runId);
  if (!task) {
    return;
  }
  await Promise.race([
    task,
    sleep(timeoutMs).then(() => {
      throw new Error(`timed out waiting for ${runId}`);
    }),
  ]);
}

export const scriptOperator = operatorActor({
  orgId: "org_home",
  actorId: "user_1",
  actorName: "test operator",
  guildId: "g_1",
  agentId: "a_1",
});
