import assert from "node:assert/strict";
import { test } from "node:test";
import { AdmissionCoordinator } from "../../src/admission/coordinator.js";
import { ActiveGenerations } from "../../src/generation/active-generations.js";
import type { RunEventBus } from "../../src/generation/events.js";
import { HomeSizes } from "../../src/generation/home-sizes.js";
import { WorkspaceLimits } from "../../src/generation/workspace.js";
import type { SandboxHandle } from "../../src/sandbox/sdk.js";
import { agentRow } from "../helpers/generation.js";
import { blockedOnLifecycle } from "../helpers/lifecycle.js";

test("a workspace measure waits for an exclusive lifecycle operation on its agent", async (t) => {
  const generations = new ActiveGenerations({} as never, new AdmissionCoordinator(), {} as never);
  const measured: string[] = [];
  const db = {
    setInstanceWorkspaceMib: async (instanceId: string) => {
      measured.push(instanceId);
    },
  };
  const ran: string[] = [];
  const run = async () => {
    ran.push("measure");
    return { exitCode: 0, stdout: "1\n", stderr: "" };
  };
  const sandbox = { commands: { run } } as unknown as SandboxHandle;
  const limits = new WorkspaceLimits({ getMachine: async () => null }, {} as RunEventBus, generations, new HomeSizes(db));
  const unlock = await generations.lockLifecycle("a_1", "exclusive");
  const measuring = await blockedOnLifecycle(t, { generations, agentId: "a_1" }, () => limits.recordSize("r_1", agentRow(), sandbox));
  assert.deepEqual(ran, [], "nothing is measured while the home may be replaced");
  assert.deepEqual(measured, []);
  unlock();
  await measuring.result;
  assert.ok(ran.length > 0, "the measure runs once the operation ends");
});
