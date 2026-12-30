import assert from "node:assert/strict";
import { test } from "node:test";
import { parseContainerMemory, reachedOwnCeiling, readContainerMemory } from "../../src/sandbox/memory.js";
import { SandboxError, type SandboxHandle } from "../../src/sandbox/sdk.js";
import { memoryReport } from "../helpers/container-memory.js";

const EVENTS = "low 0\nhigh 0\nmax 39\noom 1\noom_kill 2\noom_group_kill 5";

/** A container that answers every command with `result`. */
function containerAnswering(result: object): SandboxHandle {
  return { id: "sbx_1", commands: { run: async () => result } } as unknown as SandboxHandle;
}

test("a container's counts, ceiling and peak are read by their names", () => {
  assert.deepEqual(parseContainerMemory(`${EVENTS}\nceiling 134217728\npeak 67108864`), {
    kills: 2, ceilingHits: 1, ceilingMib: 128, peakMib: 64,
  });
});

test("a kernel that keeps no peak leaves it unknown", () => {
  assert.equal(parseContainerMemory(`${EVENTS}\nceiling 134217728\npeak `)?.peakMib, null);
});

test("a container without counts, or without a ceiling, tells nothing", () => {
  assert.equal(parseContainerMemory(""), null);
  assert.equal(parseContainerMemory("oom 1\nceiling 134217728"), null);
  assert.equal(parseContainerMemory("oom_kill 1\nceiling 134217728"), null);
  assert.equal(parseContainerMemory(`${EVENTS}\nceiling max\npeak 1`), null);
});

test("a process was ended at the container's own ceiling when the container hit it, whatever its peak", () => {
  assert.equal(reachedOwnCeiling({ ceilingHits: 1 }), true);
  assert.equal(reachedOwnCeiling({ ceilingHits: 0 }), false);
});

test("a container's memory is read by a command in it, and one that does not tell it is refused", async () => {
  const memory = { kills: 1, ceilingHits: 0, ceilingMib: 2048, peakMib: 2048 };
  assert.deepEqual(await readContainerMemory(containerAnswering(memoryReport(memory))), memory);
  await assert.rejects(readContainerMemory(containerAnswering({ exitCode: 1, logs: { stdout: [] } })), SandboxError);
});
