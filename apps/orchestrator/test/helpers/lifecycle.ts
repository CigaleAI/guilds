import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { ActiveGenerations } from "../../src/generation/active-generations.js";
import { until } from "./until.js";

/** Work that asked for an agent's lifecycle lock while another holder excluded it. */
export interface BlockedWork<T> {
  /** What the work resolves to, once the lock is released to it. */
  result: Promise<T>;
  /** Whether the work was given the lock. */
  hasLock: () => boolean;
}

/**
 * Starts `work` and resolves once it waits for the lifecycle lock of `agentId`, which the caller
 * has made sure is held; fails when the work ends, or is still
 * under way at the deadline, without waiting for it.
 */
export async function blockedOnLifecycle<T>(
  t: TestContext,
  { generations, agentId }: { generations: ActiveGenerations; agentId: string },
  work: () => Promise<T>,
): Promise<BlockedWork<T>> {
  const lock = generations.lockLifecycle.bind(generations);
  const waitForRelease = generations.waitForLockRelease.bind(generations);
  // A lock that is not free waits within the call that asks for it, before that call returns.
  let asking = false;
  let waiting = false;
  let locked = false;
  const waits = t.mock.method(generations, "waitForLockRelease", (seen: number) => {
    waiting ||= asking;
    return waitForRelease(seen);
  });
  const locks = t.mock.method(generations, "lockLifecycle", async (id: string, mode: "shared" | "exclusive") => {
    asking = id === agentId;
    const taking = lock(id, mode);
    asking = false;
    const unlock = await taking;
    locked ||= id === agentId;
    return unlock;
  });
  const result = work();
  const ended = result.then(() => assert.fail("the work ended without waiting for the lifecycle lock"));
  await Promise.race([until("the work waits for the lifecycle lock", () => waiting), ended]);
  ended.catch(() => undefined);
  waits.mock.restore();
  locks.mock.restore();
  return { result, hasLock: () => locked };
}
