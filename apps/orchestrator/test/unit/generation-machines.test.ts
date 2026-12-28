import { asInstanceId } from "../../src/lib/instance-ids.js";
import assert from "node:assert/strict";
import { PLATFORM_SEED_TOOLS } from "../../src/access/runtime.js";
import { storedToolId } from "../../src/seed/catalog.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { generationLive } from "../../src/generation/completion.js";
import { RunRequestError, SandboxStoppedError } from "../../src/generation/errors.js";
import { sleep } from "../../src/lib/event.js";
import { tempDir } from "../helpers/env.js";
import {
  AGENT_CONFIG,
  agentRow,
  completionReply,
  FakeDB,
  FakeSandboxes,
  fakeStream,
  makeLoop,
} from "../helpers/generation.js";
import { restoreBindings } from "../helpers/generation-suite.js";

const live = generationLive;

after(restoreBindings);

function platformBindings(): Array<Record<string, unknown>> {
  return PLATFORM_SEED_TOOLS.map((name) => ({
    id: `bind_${name}`,
    catalog_kind: "native_tool",
    catalog_id: storedToolId(name),
    scope: "platform",
    scope_id: null,
    enabled: true,
    connection_id: null,
  }));
}

describe("generation machines", { concurrency: 1 }, () => {
  test("secret_change_resyncs_active_runs_and_replaces_no_container", async () => {
    const db = new FakeDB({});
    db.active_secret_agent_ids = ["a_1"];
    const synced: string[] = [];
    db.listRuns = async (agentId: string) => {
      synced.push(agentId);
      return [];
    };
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    await loop.secrets.secretChanged("sec_1");
    assert.deepEqual(synced, ["a_1"]);
    assert.deepEqual(sandboxes.destroyed, []);
  });

  test("machine_change_destroys_an_idle_container_and_waits_for_a_busy_one", async () => {
    const db = new FakeDB({});
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    await loop.machines.machineChanged("mach_2");
    assert.deepEqual(sandboxes.destroyed, ["mach_2"]);
    assert.ok(!loop.machines.stale.has("mach_2"));
    await loop.beginGeneration("r_1", "a_1");
    await loop.machines.machineChanged("mach_1");
    assert.deepEqual(sandboxes.destroyed, ["mach_2"], "a busy machine keeps its container");
    assert.ok(loop.machines.stale.has("mach_1"));
    loop.endGeneration("r_1");
    await sleep(10);
    assert.deepEqual(sandboxes.destroyed, ["mach_2", "mach_1"], "the last generation on it ends");
    assert.ok(!loop.machines.stale.has("mach_1"));
  });

  test("idle_timeout_stops_the_machine", async () => {
    const db = new FakeDB({});
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 20 });
    await loop.beginGeneration("r_1", "a_1");
    loop.endGeneration("r_1");
    assert.ok(loop.machines.idle.has("mach_1"));
    await loop.machines.idle.get("mach_1")?.promise;
    assert.deepEqual(sandboxes.destroyed, ["mach_1"]);
    assert.ok(!loop.machines.idle.has("mach_1"));
  });

  test("a_machine_stays_up_while_another_agent_on_it_generates", async () => {
    const db = new FakeDB({});
    const other = { ...db.agent, id: "a_2", instance_id: asInstanceId("a_2"), machine_slot: 1 };
    const getAgent = db.getAgent.bind(db);
    db.getAgent = async (agentId: string) => (agentId === "a_2" ? other : getAgent(agentId));
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 20 });
    await loop.beginGeneration("r_1", "a_1");
    await loop.beginGeneration("r_2", "a_2");
    loop.endGeneration("r_1");
    assert.ok(!loop.machines.idle.has("mach_1"), "a_2 still generates on mach_1");
    assert.ok(loop.generations.isMachineBusy("mach_1"));
    loop.endGeneration("r_2");
    await loop.machines.idle.get("mach_1")?.promise;
    assert.deepEqual(sandboxes.destroyed, ["mach_1"]);
  });

  test("idle_timeout_is_cancelled_by_next_generation", async () => {
    const db = new FakeDB({});
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 50 });
    await loop.beginGeneration("r_1", "a_1");
    loop.endGeneration("r_1");
    const armed = loop.machines.idle.get("mach_1");
    assert.ok(armed);
    await loop.beginGeneration("r_2", "a_1");
    assert.ok(armed.abort.signal.aborted);
    assert.ok(!loop.machines.idle.has("mach_1"));
    await armed.promise;
    assert.deepEqual(sandboxes.destroyed, []);
    loop.endGeneration("r_2");
    loop.machines.cancelIdle("mach_1");
  });

  test("reconcile_starts_idle_timer_for_running_machines", async () => {
    const db = new FakeDB({});
    db.listActiveRuns = async () => [];
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 20 });
    await loop.reconcile();
    assert.ok(loop.machines.idle.has("mach_1"));
    await loop.machines.idle.get("mach_1")?.promise;
    assert.deepEqual(sandboxes.destroyed, ["mach_1"]);
  });

  test("generate_drops_browser_when_it_is_now_off", async () => {
    restoreBindings();
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      browser: true,
      tools: [
        { type: "function" as const, function: { name: "browser_navigate", description: "", parameters: { type: "object" } } },
        { type: "function" as const, function: { name: "note_find", description: "", parameters: { type: "object" } } },
      ],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    db.agent.config = { ...AGENT_CONFIG, browser: false };
    db.bindings = platformBindings();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    live.streamCompletion = fakeStream(db, [
      { id: "call_1", type: "function" as const, function: { name: "browser_navigate", arguments: '{"url":"https://example.com"}' } },
    ]);
    await loop.generator.generate("r_1", 1);
    const tools = db.messages
      .filter((row) => (row.payload as Record<string, unknown>).role === "tool")
      .map((row) => row.payload as Record<string, unknown>);
    assert.equal(tools.length, 1);
    assert.match(String(tools[0]?.content), /not offered this run/);
    restoreBindings();
  });

  test("generate_starts_browser_sandbox", async () => {
    restoreBindings();
    const snapshot = {
      model: "openrouter/openai/gpt-4o-mini",
      temperature: 0,
      max_tokens: 32,
      max_steps: 30,
      browser: true,
      tools: [],
      secrets: [],
    };
    const db = new FakeDB(snapshot);
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    live.streamCompletion = async function* stream() {
      yield ["done", completionReply("done")];
    };
    await loop.generator.generate("r_1", 1);
    assert.deepEqual(sandboxes.browser_starts, [], "Chrome starts on the first browser call, not with the run");
    assert.ok(existsSync(path.join(loop.machines.workspaceRoot, "mach_1", "a_1", ".browser")));
    restoreBindings();
  });

  test("ensure_browser_requires_flag", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: false };
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), new FakeSandboxes());
    await assert.rejects(() => loop.machines.ensureBrowser("a_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /browser is not enabled/);
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("ensure_browser_fills_sparse_recipe_config", async () => {
    const db = new FakeDB({});
    db.agent.config = { model: AGENT_CONFIG.model, browser: true };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, {
      idleTimeoutMs: 15 * 60 * 1000,
    });
    const sandbox = await loop.machines.ensureBrowser("a_1");
    assert.ok(sandbox);
    assert.deepEqual(sandboxes.browser_starts, ["a_1"]);
    loop.machines.cancelIdle("mach_1");
    loop.machines.cancelBrowserIdle("a_1");
  });

  test("ensure_browser_wakes_the_machine_and_starts_the_agents_chrome", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: true };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, {
      idleTimeoutMs: 15 * 60 * 1000,
    });
    const sandbox = await loop.machines.ensureBrowser("a_1");
    assert.ok(sandbox);
    assert.deepEqual(sandboxes.created.map((machine) => machine.id), ["mach_1"]);
    assert.deepEqual(sandboxes.browser_starts, ["a_1"]);
    assert.ok(loop.machines.idle.has("mach_1"));
    assert.ok(loop.machines.browserIdle.has("a_1"));
    loop.machines.cancelIdle("mach_1");
    loop.machines.cancelBrowserIdle("a_1");
  });

  test("ensure_browser_during_generation_keeps_running_machine", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: true };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    sandboxes.running.add("mach_1");
    await loop.beginGeneration("r_1", "a_1");
    const sandbox = await loop.machines.ensureBrowser("a_1");
    assert.ok(sandbox);
    assert.deepEqual(sandboxes.created, []);
    assert.deepEqual(sandboxes.browser_starts, ["a_1"]);
    assert.ok(!loop.machines.idle.has("mach_1"));
    loop.machines.cancelBrowserIdle("a_1");
  });

  test("the_agents_chrome_stops_after_its_idle_timeout_and_the_machine_stays", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: true };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 30 });
    sandboxes.running.add("mach_1");
    await loop.machines.ensureBrowser("a_1");
    loop.machines.cancelIdle("mach_1");
    await sleep(90);
    assert.deepEqual(sandboxes.stopped, [{ agentId: "a_1", what: "browser" }]);
    assert.deepEqual(sandboxes.destroyed, []);
  });

  test("an_instances_chrome_stays_up_while_it_generates_its_idle_stop_armed_again", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: true };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 30 });
    sandboxes.running.add("mach_1");
    await loop.beginGeneration("r_1", "a_1");
    await loop.machines.ensureBrowser("a_1");
    await sleep(90);
    assert.deepEqual(sandboxes.stopped, [], "a generation may be using its Chrome");
    assert.ok(loop.machines.browserIdle.has("a_1"), "the idle stop is armed again");
    loop.endGeneration("r_1");
    loop.machines.cancelIdle("mach_1");
    await sleep(90);
    assert.deepEqual(sandboxes.stopped, [{ agentId: "a_1", what: "browser" }]);
    loop.machines.cancelTimers();
  });

  test("each_instance_has_its_own_chrome_idle_stop", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: true };
    const primary = agentRow({ config: { ...AGENT_CONFIG, browser: true } });
    const second = { ...primary, instance_id: asInstanceId("ai_seat_2"), instance_ordinal: 2 };
    const getAgent = db.getAgent.bind(db);
    db.getAgent = async (agentId: string, instanceId?: string) =>
      instanceId === second.instance_id ? second : getAgent(agentId);
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 60 });
    const sandbox = { id: "sbx_fake", commands: sandboxes.commands } as never;
    await loop.machines.ensureRunBrowser(primary, sandbox);
    await loop.machines.ensureRunBrowser(second, sandbox);
    assert.deepEqual(sandboxes.browser_instance_starts, ["a_1", "ai_seat_2"]);
    // Browser calls on the second instance keep its Chrome up; the primary's times out alone.
    for (let tick = 0; tick < 10; tick += 1) {
      await sleep(15);
      loop.machines.touchSandbox("a_1", second.instance_id);
    }
    assert.deepEqual(sandboxes.browser_instance_stops, ["a_1"]);
    assert.ok(loop.machines.browserIdle.has("ai_seat_2"));
    await sleep(150);
    assert.deepEqual(sandboxes.browser_instance_stops, ["a_1", "ai_seat_2"]);
    // A browser settings change stops every instance's Chrome that runs.
    await loop.machines.ensureRunBrowser(second, sandbox);
    await loop.machines.agentBrowserChanged("a_1");
    assert.deepEqual(sandboxes.browser_instance_stops.slice(2), ["a_1", "ai_seat_2"]);
    assert.deepEqual(loop.machines.browserIdle.keys(), []);
    loop.machines.cancelIdle("mach_1");
  });

  test("a_browser_language_change_restarts_only_that_agents_chrome", async () => {
    const db = new FakeDB({});
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    await loop.machines.agentBrowserChanged("a_1");
    assert.deepEqual(sandboxes.stopped, [{ agentId: "a_1", what: "browser" }]);
    assert.deepEqual(sandboxes.destroyed, []);
  });

  test("ensure_cli_wakes_plain_sandbox_and_starts_terminal", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: false };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, {
      idleTimeoutMs: 5 * 60 * 1000,
    });
    const sandbox = await loop.machines.ensureCli("a_1");
    assert.ok(sandbox);
    assert.deepEqual(sandboxes.created.map((machine) => machine.id), ["mach_1"]);
    assert.deepEqual(sandboxes.browser_starts, []);
    assert.equal(sandboxes.cli_starts, 1);
    assert.ok(loop.machines.idle.has("mach_1"));
    loop.machines.cancelIdle("mach_1");
  });

  test("ensure_cli_runs_on_the_machine_of_its_tier", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: true };
    Object.assign(db.agent, { machine_box: "custom", machine_cpu: "1.5", machine_memory_mib: 3072 });
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, {
      idleTimeoutMs: 5 * 60 * 1000,
    });
    await loop.machines.ensureCli("a_1");
    assert.deepEqual(sandboxes.created, [{ id: "mach_1", orgId: "org_1", box: "custom", cpu: 1.5, memoryMib: 3072 }]);
    loop.machines.cancelIdle("mach_1");
  });

  test("ensure_cli_waits_for_an_exclusive_lifecycle_operation_on_the_agent", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: false };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 5 * 60 * 1000 });
    const unlock = await loop.generations.lockLifecycle("a_1", "exclusive");
    const starting = loop.machines.ensureCli("a_1");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sandboxes.cli_starts, 0, "the terminal never starts in a home a lifecycle operation replaces");
    unlock();
    await starting;
    assert.equal(sandboxes.cli_starts, 1);
    loop.machines.cancelIdle("mach_1");
  });

  test("ensure_cli_during_generation_uses_running_machine", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: false };
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    sandboxes.running.add("mach_1");
    await loop.beginGeneration("r_1", "a_1");
    const sandbox = await loop.machines.ensureCli("a_1");
    assert.ok(sandbox);
    assert.deepEqual(sandboxes.created, []);
    assert.equal(sandboxes.cli_starts, 1);
    assert.ok(!loop.machines.idle.has("mach_1"));
  });

  test("ensure_cli_reports_terminal_start_failure", async () => {
    const db = new FakeDB({});
    db.agent.config = { ...AGENT_CONFIG, browser: false };
    const sandboxes = new FakeSandboxes();
    sandboxes.cli_failure = "terminal failed to start";
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, {
      idleTimeoutMs: 5 * 60 * 1000,
    });
    await assert.rejects(() => loop.machines.ensureCli("a_1"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.equal(error.status, 503);
      assert.match(error.detail, /terminal failed to start/);
      return true;
    });
    loop.machines.cancelIdle("mach_1");
  });

  /** The four Browser and CLI view calls, each for one named instance. */
  const VIEW_CALLS: Array<[string, (loop: ReturnType<typeof makeLoop>, instanceId: string) => Promise<unknown>]> = [
    ["ensureCli", (loop, instanceId) => loop.machines.ensureCli("a_1", instanceId)],
    ["ensureBrowser", (loop, instanceId) => loop.machines.ensureBrowser("a_1", instanceId)],
    ["cliProxyTarget", (loop, instanceId) => loop.machines.cliProxyTarget("a_1", instanceId)],
    ["browserProxyTarget", (loop, instanceId) => loop.machines.browserProxyTarget("a_1", instanceId)],
  ];

  /** A loop whose agent is instance #2 on a running machine, with the lifecycle lock held exclusive. */
  async function queuedView(): Promise<{ db: FakeDB; sandboxes: FakeSandboxes; loop: ReturnType<typeof makeLoop>; unlock: () => void }> {
    const db = new FakeDB({});
    Object.assign(db.agent, { config: { ...AGENT_CONFIG, browser: true }, instance_id: asInstanceId("ins_2"), instance_ordinal: 2, machine_slot: 1 });
    const sandboxes = new FakeSandboxes();
    sandboxes.running.add("mach_1");
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 5 * 60 * 1000 });
    const unlock = await loop.generations.lockLifecycle("a_1", "exclusive");
    return { db, sandboxes, loop, unlock };
  }

  for (const [name, call] of VIEW_CALLS) {
    test(`${name}_queued_behind_a_removal_never_reaches_the_removed_instance`, async () => {
      const { db, sandboxes, loop, unlock } = await queuedView();
      const view = call(loop, "ins_2");
      await sleep(20);
      // The removal finishes while the view waits: #2 is gone, the agent reads as its primary. A new
      // row, so a read taken before the lock keeps the old one.
      db.agent = { ...db.agent, instance_id: asInstanceId("a_1"), instance_ordinal: 1, machine_slot: 0 };
      unlock();
      await assert.rejects(view, (error: unknown) => error instanceof RunRequestError && error.status === 404);
      assert.deepEqual(sandboxes.views, [], "no start and no target for the removed instance");
      loop.machines.cancelIdle("mach_1");
    });

    test(`${name}_queued_behind_a_move_uses_the_new_machine_and_slot`, async () => {
      const { db, sandboxes, loop, unlock } = await queuedView();
      const view = call(loop, "ins_2");
      await sleep(20);
      // The move finishes while the view waits: #2 now sits in slot 3 of mach_2, already running.
      db.agent = { ...db.agent, machine_id: "mach_2", machine_slot: 3 };
      sandboxes.running.add("mach_2");
      unlock();
      await view;
      assert.ok(sandboxes.views.length > 0);
      for (const seen of sandboxes.views) {
        assert.deepEqual([seen.machineId, seen.slot, seen.instanceId], ["mach_2", 3, "ins_2"], `${seen.what} used a stale seat`);
      }
      assert.ok(sandboxes.created.every((machine) => machine.id === "mach_2"), "no container for the old machine");
      loop.machines.cancelIdle("mach_1");
      loop.machines.cancelIdle("mach_2");
    });
  }

  test("cli_proxy_target_needs_a_running_sandbox_and_carries_the_secret_path", async () => {
    const db = new FakeDB({});
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes);
    await assert.rejects(() => loop.machines.cliProxyTarget("a_1"), (error: unknown) => {
      assert.ok(error instanceof SandboxStoppedError);
      assert.equal(error.status, 503);
      assert.match(error.detail, /sandbox is not running/);
      return true;
    });
    assert.equal(sandboxes.running.size, 0, "a proxied view does not wake the machine");
    assert.equal(sandboxes.cli_starts, 0);
    sandboxes.running.add("mach_1");
    const [base, headers] = await loop.machines.cliProxyTarget("a_1");
    assert.equal(base, `http://cli.test/t/${sandboxes.cli_token}`);
    assert.deepEqual(headers, { "OPEN-SANDBOX-API-KEY": "k" });
    assert.equal(sandboxes.cli_starts, 1);
  });

  test("touch_sandbox_restarts_only_an_armed_idle_timer", async () => {
    const db = new FakeDB({});
    const sandboxes = new FakeSandboxes();
    const loop = makeLoop(db, {}, tempDir("guilds-gen-"), sandboxes, { idleTimeoutMs: 60_000 });
    loop.machines.touchSandbox("a_1");
    await sleep(5);
    assert.ok(!loop.machines.idle.has("mach_1"));
    loop.machines.armIdle("mach_1");
    loop.machines.armBrowserIdle("a_1");
    const armed = loop.machines.idle.get("mach_1");
    const chrome = loop.machines.browserIdle.get("a_1");
    loop.machines.touchSandbox("a_1");
    await sleep(5);
    const restarted = loop.machines.idle.get("mach_1");
    assert.ok(restarted);
    assert.notEqual(restarted, armed);
    assert.notEqual(loop.machines.browserIdle.get("a_1"), chrome, "pane input keeps the agent's Chrome up");
    await loop.beginGeneration("r_1", "a_1");
    loop.machines.armIdle("mach_1");
    const duringRun = loop.machines.idle.get("mach_1");
    loop.machines.touchSandbox("a_1");
    await sleep(5);
    assert.equal(loop.machines.idle.get("mach_1"), duringRun);
    loop.machines.cancelIdle("mach_1");
    loop.machines.cancelBrowserIdle("a_1");
  });
});
