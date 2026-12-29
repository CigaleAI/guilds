import assert from "node:assert/strict";
import { test } from "node:test";
import { HomeSizes } from "../../src/generation/home-sizes.js";
import type { InstanceId } from "../../src/lib/instance-ids.js";
import type { SandboxHandle } from "../../src/sandbox/sdk.js";
import { helperAnswer } from "../helpers/code-sandbox.js";
import { agentRow, deferred } from "../helpers/generation.js";

/** A container whose home is measured at `mib` once `answered` resolves. */
function homeOf(mib: number, answered: Promise<void> = Promise.resolve()): SandboxHandle {
  return { id: "sbx", commands: { run: async () => { await answered; return helperAnswer({ mib }); } } } as unknown as SandboxHandle;
}

/** Homes whose stored sizes a test reads, in the order they were written. */
function sizesStored(write: (mib: number) => Promise<void> = async () => undefined) {
  const stored: Array<[string, number]> = [];
  const homes = new HomeSizes({
    setInstanceWorkspaceMib: async (instanceId: InstanceId, mib: number) => {
      await write(mib);
      stored.push([instanceId, mib]);
    },
  });
  return { homes, stored };
}

const other = { ...agentRow(), instance_id: "i_0123456789abcdef" } as ReturnType<typeof agentRow>;

test("a measure that ends after one begun later stores nothing, and answers with the size that stands", async () => {
  const { homes, stored } = sizesStored();
  const gate = deferred<void>();
  const early = homes.measure("", agentRow(), homeOf(900, gate.promise));
  assert.equal(await homes.measure("", agentRow(), homeOf(100)), 100);
  assert.equal(await homes.measure("", other, homeOf(50)), 50);
  gate.resolve();
  assert.equal(await early, 100);
  assert.deepEqual(stored, [["a_1", 100], [other.instance_id, 50]]);
});

test("a measure that ends before one begun later is stored, and then the later one", async () => {
  const { homes, stored } = sizesStored();
  const gate = deferred<void>();
  const early = homes.measure("", agentRow(), homeOf(900));
  const late = homes.measure("", agentRow(), homeOf(100, gate.promise));
  assert.equal(await early, 900);
  gate.resolve();
  assert.equal(await late, 100);
  assert.deepEqual(stored, [["a_1", 900], ["a_1", 100]]);
});

test("a later measure is written after the write of an earlier one", async () => {
  const [writing, gate] = [deferred<void>(), deferred<void>()];
  const { homes, stored } = sizesStored(async (mib) => {
    if (mib === 900) {
      writing.resolve();
      await gate.promise;
    }
  });
  const early = homes.measure("", agentRow(), homeOf(900));
  await writing.promise;
  const late = homes.measure("", agentRow(), homeOf(100));
  gate.resolve();
  await Promise.all([early, late]);
  assert.deepEqual(stored, [["a_1", 900], ["a_1", 100]]);
});

test("a later measure that is not stored does not keep an earlier one from being", async () => {
  const { homes, stored } = sizesStored(async (mib) => {
    if (mib === 100) throw new Error("the database is away");
  });
  const gate = deferred<void>();
  const early = homes.measure("", agentRow(), homeOf(900, gate.promise));
  await assert.rejects(homes.measure("", agentRow(), homeOf(100)), /the database is away/);
  gate.resolve();
  assert.equal(await early, 900);
  assert.deepEqual(stored, [["a_1", 900]]);
});
