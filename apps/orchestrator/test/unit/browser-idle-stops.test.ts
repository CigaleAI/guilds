import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentRow } from "../../src/db/agents.js";
import { sleep } from "../../src/lib/event.js";
import { asInstanceId } from "../../src/lib/instance-ids.js";
import type { AgentSeat } from "../../src/sandbox/index.js";
import type { SandboxHandle } from "../../src/sandbox/sdk.js";
import { tempDir } from "../helpers/env.js";
import { AGENT_CONFIG, agentRow, deferred, FakeCommands, FakeDB, FakeSandboxes, makeLoop } from "../helpers/generation.js";

// Each instance's Chrome idle stop and the browser settings stop run under the agent's exclusive
// lifecycle lock, re-check the instance there, and do nothing once the arming they belong to went
// stale; operator input on one instance's view keeps that instance's Chrome up.

const SECOND = asInstanceId("inst_01MAN6QQG6ATXRFZBWG0NQJ66Y");

/** A loop over a browser agent a_1 with a second instance, whose row `present` keeps or removes. */
function twoBrowsers(idleTimeoutMs: number) {
  const db = new FakeDB({});
  db.agent.config = { ...AGENT_CONFIG, browser: true };
  const primary = agentRow({ config: { ...AGENT_CONFIG, browser: true } });
  const second: AgentRow = { ...primary, instance_id: SECOND, instance_ordinal: 2, machine_slot: 1 };
  const present = { second: true };
  const getAgent = db.getAgent.bind(db);
  db.getAgent = async (agentId: string, instanceId?: string) => {
    if (instanceId === SECOND) {
      return present.second ? second : null;
    }
    return getAgent(agentId);
  };
  const sandboxes = new FakeSandboxes();
  sandboxes.running.add("mach_1");
  const loop = makeLoop(db, {}, tempDir("guilds-idle-"), sandboxes, { idleTimeoutMs });
  const sandbox: SandboxHandle = { id: "sbx_fake", commands: new FakeCommands() };
  return { loop, sandboxes, primary, second, present, sandbox };
}

test("input on the second instance's view restarts its Chrome idle stop and leaves the primary's", async () => {
  const { loop, primary, second, sandbox } = twoBrowsers(60_000);
  await loop.machines.ensureRunBrowser(primary, sandbox);
  await loop.machines.ensureRunBrowser(second, sandbox);
  const primaryArming = loop.machines.browserIdle.get("a_1");
  const secondArming = loop.machines.browserIdle.get(SECOND);
  loop.machines.touchSandbox("a_1", SECOND);
  assert.notEqual(loop.machines.browserIdle.get(SECOND), secondArming, "the second instance's Chrome is kept up");
  assert.equal(loop.machines.browserIdle.get("a_1"), primaryArming, "the primary's countdown goes on");
  loop.machines.cancelTimers();
});

test("an idle stop that waited for the lock while input arrived stops nothing", async () => {
  const { loop, sandboxes, second, sandbox } = twoBrowsers(20);
  await loop.machines.ensureRunBrowser(second, sandbox);
  const unlock = await loop.generations.lockLifecycle("a_1", "exclusive");
  await sleep(50);
  // The timeout passed; its stop waits for the lock. Input now makes that arming stale.
  loop.machines.touchSandbox("a_1", SECOND);
  unlock();
  await sleep(5);
  assert.deepEqual(sandboxes.browser_instance_stops, [], "the stale stop did nothing once it had the lock");
  assert.ok(loop.machines.browserIdle.has(SECOND), "the input's own countdown runs");
  loop.machines.cancelTimers();
});

test("an idle stop waits for a removal under way and stops nothing of the instance it removed", async () => {
  const { loop, sandboxes, second, present, sandbox } = twoBrowsers(20);
  const order: string[] = [];
  const stopBrowser = sandboxes.stopBrowser.bind(sandboxes);
  sandboxes.stopBrowser = async (handle: unknown, seat: AgentSeat) => {
    order.push(`stop ${seat.instanceId}`);
    return stopBrowser(handle, seat);
  };
  await loop.machines.ensureRunBrowser(second, sandbox);
  await loop.generations.withLifecycle("a_1", "exclusive", async () => {
    order.push("removal begins");
    await sleep(50);
    present.second = false;
    order.push("removal ends");
  });
  await sleep(30);
  assert.deepEqual(order, ["removal begins", "removal ends"], "the queued stop found the instance gone");
  loop.machines.cancelTimers();
});

test("an idle stop waits for a browser start under way, which makes it stale", async () => {
  const { loop, sandboxes } = twoBrowsers(20);
  const order: string[] = [];
  const starting = deferred();
  const startBrowser = sandboxes.startBrowser.bind(sandboxes);
  const stopBrowser = sandboxes.stopBrowser.bind(sandboxes);
  // The machine's own idle stop, which takes no lock, keeps its container here.
  sandboxes.destroy = async () => undefined;
  await loop.machines.ensureBrowser("a_1");
  sandboxes.startBrowser = async (handle: unknown, seat: AgentSeat) => {
    order.push("start begins");
    await starting.promise;
    order.push("start ends");
    return startBrowser(handle, seat);
  };
  sandboxes.stopBrowser = async (handle: unknown, seat: AgentSeat) => {
    order.push("stop");
    return stopBrowser(handle, seat);
  };
  const start = loop.machines.ensureBrowser("a_1");
  await sleep(50);
  starting.resolve();
  await start;
  assert.deepEqual(order, ["start begins", "start ends"], "the stop queued behind the start did not run");
  await sleep(50);
  assert.deepEqual(order, ["start begins", "start ends", "stop"], "the start's own arming stops it later");
  loop.machines.cancelTimers();
});

test("an instance's idle stop re-checks under the lock that it is still ready", async () => {
  const { loop, sandboxes, second, sandbox } = twoBrowsers(20);
  await loop.machines.ensureRunBrowser(second, sandbox);
  second.instance_state = "removing";
  await sleep(50);
  assert.deepEqual(sandboxes.browser_instance_stops, []);
  loop.machines.cancelTimers();
});

test("a browser settings stop waits for the agent's lifecycle lock", async () => {
  const { loop, sandboxes, primary, sandbox } = twoBrowsers(60_000);
  await loop.machines.ensureRunBrowser(primary, sandbox);
  const unlock = await loop.generations.lockLifecycle("a_1", "exclusive");
  const changed = loop.machines.agentBrowserChanged("a_1");
  await sleep(20);
  assert.deepEqual(sandboxes.browser_instance_stops, [], "no stop while a lifecycle operation holds the agent");
  unlock();
  await changed;
  assert.deepEqual(sandboxes.browser_instance_stops, ["a_1"]);
  loop.machines.cancelTimers();
});
