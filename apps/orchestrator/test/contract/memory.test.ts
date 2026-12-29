import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunGeneration } from "../../src/generation/events.js";
import { MemoryPressure } from "../../src/generation/memory-pressure.js";
import type { AgentSeat } from "../../src/sandbox/index.js";
import type { MachineSpec } from "../../src/sandbox/runtime.js";
import { exitCodeOf, type SandboxHandle } from "../../src/sandbox/sdk.js";
import { ContractRuntimes, contractMachine, contractSeat, contractSpec, runtimeImageMissing } from "../helpers/contract-runtimes.js";
import { FakeRuntimeRows } from "../helpers/containers.js";

const HOLDS_SECONDS = 5;

/** The command of a process that takes `mib` of memory and holds it for `seconds`. */
function taking(mib: number, seconds: number): string {
  return `python3 -c 'import time; held = bytearray(${mib} * 1024 * 1024); time.sleep(${seconds})'`;
}

/** The containers of `seats` with a ceiling of `ceilingMib` each, and the messages shown on the run each one last ran. */
async function watched(runtimes: ContractRuntimes, machine: MachineSpec, seats: readonly AgentSeat[], ceilingMib: number) {
  const db = new FakeRuntimeRows();
  const shown = new Map<string, string[]>();
  const replaced: string[] = [];
  const memory = new MemoryPressure({
    db,
    sandboxes: runtimes.sandboxes,
    runtimes: { replaceInstance: async (instanceId) => void replaced.push(instanceId) },
    events: {
      recordError: async ({ runId }: RunGeneration, _operation, cause) => {
        shown.set(runId, [...(shown.get(runId) ?? []), cause instanceof Error ? cause.message : ""]);
      },
    },
  });
  const containers: SandboxHandle[] = [];
  for (const seat of seats) {
    const { sandbox, creation } = await runtimes.sandboxes.ensure({ ...contractSpec(seat, machine), memoryMib: ceilingMib }, `rt_${seat.instanceId}`);
    await db.saveRuntime({ instance_id: seat.instanceId, machine_id: machine.id, state: "running", creation });
    await memory.followTurn(seat.instanceId, { runId: `r_${seat.agentId}`, generation: 1, log: {} });
    containers.push(sandbox);
  }
  return { memory, shown, replaced, containers };
}

test("a process past its container's ceiling is shown on the run as the instance's own, once", { skip: runtimeImageMissing }, async () => {
  const machine = { ...contractMachine("ceiling"), memoryMib: 1024 };
  const runtimes = await ContractRuntimes.start(machine);
  const seat = contractSeat("a_contract_ceiling", machine);
  try {
    const { memory, shown, replaced, containers: [container] } = await watched(runtimes, machine, [seat], 256);
    assert.ok(container);
    await memory.checkRunning();
    assert.equal(shown.size, 0, "nothing was ended yet");
    const ended = await container.commands.run(taking(400, 0), { timeoutSeconds: 30 });
    assert.notEqual(exitCodeOf(ended), 0);
    await memory.checkRunning();
    await memory.checkRunning();
    assert.deepEqual([...shown], [
      ["r_a_contract_ceiling", ["a process of this agent was stopped for memory: the instance reached its 256 MiB ceiling"]],
    ]);
    assert.deepEqual(replaced, [seat.instanceId]);
  } finally {
    await runtimes.stop([seat]);
  }
});

test("a process ended because two containers filled their pool is shown as the machine's, though one had cached files up to its ceiling", { skip: runtimeImageMissing }, async () => {
  const machine = { ...contractMachine("pool"), memoryMib: 640 };
  const runtimes = await ContractRuntimes.start(machine);
  const [left, right] = [contractSeat("a_contract_pool_left", machine), contractSeat("a_contract_pool_right", machine)];
  try {
    const { memory, shown, containers: [first, second] } = await watched(runtimes, machine, [left, right], 512);
    assert.ok(first && second);
    await first.commands.run("head -c 700M /dev/zero > /tmp/cached && cat /tmp/cached > /dev/null", { timeoutSeconds: 60 });
    await Promise.all([first, second].map((container) => container.commands.run(taking(400, HOLDS_SECONDS), { timeoutSeconds: 60 })));
    await memory.checkRunning();
    const messages = [...shown.values()].flat();
    assert.ok(messages.length > 0, "one of the two lost a process");
    for (const message of messages) {
      assert.match(message, /^a process of this agent was stopped for memory: its machine default reached its limit \(the instance held at most \d+ MiB of its 512 MiB\)$/);
    }
  } finally {
    await runtimes.stop([left, right]);
  }
});
