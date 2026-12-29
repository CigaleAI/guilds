import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { RunGeneration } from "../../src/generation/events.js";
import { MemoryPressure } from "../../src/generation/memory-pressure.js";
import { agentHome } from "../../src/lib/agent-file.js";
import { agentSandbox, seatEnvironment, type AgentSeat } from "../../src/sandbox/index.js";
import type { MachineSpec } from "../../src/sandbox/runtime.js";
import { stdoutOf, type CommandResult, type SandboxHandle } from "../../src/sandbox/sdk.js";
import { ContractRuntimes, contractMachine, contractSeat, contractSpec, runtimeImageMissing } from "../helpers/contract-runtimes.js";
import { FakeRuntimeRows } from "../helpers/containers.js";

const HOLDS_SECONDS = 5;

/** The command of a process that takes `mib` of memory and holds it for `seconds`. */
function taking(mib: number, seconds: number): string {
  return `python3 -c 'import time; held = bytearray(${mib} * 1024 * 1024); time.sleep(${seconds})'`;
}

/** The command of `processes` that each hold less than a command daemon does, about 10 MiB, and together fill a limit. */
function crowd(processes: number): string {
  return `for _ in $(seq ${processes}); do ${taking(4, HOLDS_SECONDS)} & done; wait`;
}

/** The command of a process that fills `mib` of shared memory, which stays full once the process is gone. */
function leaving(mib: number): string {
  const size = `${mib} * 1024 * 1024`;
  return "python3 -c 'import ctypes; c = ctypes.CDLL(None); c.shmat.restype = ctypes.c_void_p; "
    + `at = c.shmat(c.shmget(0, ${size}, 0o1600), None, 0); ctypes.memset(at, 1, ${size})'`;
}

/** Runs `command` as the agent of `seat` does, and returns how it ended. */
async function runAsAgent(container: SandboxHandle, seat: AgentSeat, command: string): Promise<CommandResult> {
  const agent = agentSandbox(container, agentHome(seat.instanceId), seatEnvironment(seat));
  return agent.commands.run(command, { timeoutSeconds: 60 });
}

/** The process id of the container's command daemon, which a daemon that no longer runs does not tell. */
async function daemonPid(container: SandboxHandle): Promise<string> {
  const pid = stdoutOf(await container.commands.run("pgrep -x execd", { timeoutSeconds: 10 }));
  assert.match(pid, /^\d+$/);
  return pid;
}

/** The containers of `seats` with a ceiling of `ceilingMib` each, and the messages shown on the run each one last ran. */
async function watched(runtimes: ContractRuntimes, machine: MachineSpec, seats: readonly AgentSeat[], ceilingMib: number) {
  const db = new FakeRuntimeRows();
  const shown = new Map<string, string[]>();
  const replaced: string[] = [];
  const memory = new MemoryPressure({
    db,
    sandboxes: runtimes.sandboxes,
    runtimes: { replaceInstance: async (instanceId) => void replaced.push(instanceId), listReadRuntimes: async () => db.listRuntimes() },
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
    const daemon = await daemonPid(container);
    await runAsAgent(container, seat, crowd(60));
    assert.equal(await daemonPid(container), daemon);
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
    // Each part reaches the disk before the next, so the files in memory can be given up and no process is ended for them.
    await runAsAgent(
      first,
      left,
      "for _ in $(seq 7); do head -c 100M /dev/zero >> /tmp/cached; sync /tmp/cached; done; cat /tmp/cached > /dev/null",
    );
    const daemons = await Promise.all([first, second].map(daemonPid));
    await Promise.all([runAsAgent(first, left, crowd(45)), runAsAgent(second, right, crowd(45))]);
    assert.deepEqual(await Promise.all([first, second].map(daemonPid)), daemons);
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

test("the process that holds the memory is ended, and the agent's smaller one beside it is not", { skip: runtimeImageMissing }, async () => {
  const machine = { ...contractMachine("largest"), memoryMib: 1024 };
  const runtimes = await ContractRuntimes.start(machine);
  const seat = contractSeat("a_contract_largest", machine);
  try {
    const { containers: [container] } = await watched(runtimes, machine, [seat], 256);
    assert.ok(container);
    const daemon = await daemonPid(container);
    const ended = await runAsAgent(
      container,
      seat,
      `${taking(40, HOLDS_SECONDS)} & small=$!; ${taking(400, 0)}; echo "large $?"; wait $small; echo "small $?"`,
    );
    assert.equal(stdoutOf(ended), "large 137\nsmall 0");
    assert.equal(await daemonPid(container), daemon);
  } finally {
    await runtimes.stop([seat]);
  }
});

test("a container with no process of its agent left to end stops, and the instance's next start replaces it", { skip: runtimeImageMissing }, async () => {
  const machine = { ...contractMachine("emptied"), memoryMib: 1024 };
  const runtimes = await ContractRuntimes.start(machine);
  const seat = contractSeat("a_contract_emptied", machine);
  const spec = { ...contractSpec(seat, machine), memoryMib: 256 };
  try {
    const { sandbox } = await runtimes.sandboxes.ensure(spec, "rt_emptied");
    await runAsAgent(sandbox, seat, leaving(400));
    // The daemon writes the file itself, so it is the one that finds no memory.
    await assert.rejects(sandbox.files!.writeFiles([{ path: "/tmp/upload", data: Buffer.alloc(200 * 1024 * 1024) }]));
    const deadline = Date.now() + 20_000;
    while (await runtimes.sandboxes.fits(spec)) {
      assert.ok(Date.now() < deadline, "the container stops");
      await delay(500);
    }
    const next = await runtimes.sandboxes.ensure(spec, "rt_next");
    assert.equal(next.creation, "rt_next");
    await daemonPid(next.sandbox);
  } finally {
    await runtimes.stop([seat]);
  }
});
