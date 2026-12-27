import assert from "node:assert/strict";
import { test } from "node:test";
import { AdmissionCoordinator } from "../../src/admission/coordinator.js";
import { ActiveGenerations } from "../../src/generation/active-generations.js";
import type { RunEventBus } from "../../src/generation/events.js";
import { WorkspaceLimits, type WorkspaceLimitsDatabase } from "../../src/generation/workspace.js";
import type { SandboxHandle } from "../../src/sandbox/sdk.js";
import { agentRow } from "../helpers/generation.js";

test("a workspace measure waits for an exclusive lifecycle operation on its agent", async () => {
  const generations = new ActiveGenerations({} as never, new AdmissionCoordinator(), {} as never);
  const measured: string[] = [];
  const db = {
    setInstanceWorkspaceMib: async (instanceId: string) => {
      measured.push(instanceId);
    },
    setMachineWorkspaceMib: async () => undefined,
  } as unknown as WorkspaceLimitsDatabase;
  const ran: string[] = [];
  const run = async () => {
    ran.push("measure");
    return { exitCode: 0, stdout: "1\n", stderr: "" };
  };
  const sandbox = { commands: { run } } as unknown as SandboxHandle;
  const limits = new WorkspaceLimits(db, {} as RunEventBus, generations);
  const unlock = await generations.lockLifecycle("a_1", "exclusive");
  const measuring = limits.recordSize("r_1", agentRow(), sandbox);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(ran, [], "nothing is measured while the home may be replaced");
  assert.deepEqual(measured, []);
  unlock();
  await measuring;
  assert.ok(ran.length > 0, "the measure runs once the operation ends");
});
