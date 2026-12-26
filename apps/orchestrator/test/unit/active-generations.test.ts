import assert from "node:assert/strict";
import { captureLogLines } from "../helpers/log-lines.js";
import { test } from "node:test";
import { AdmissionCoordinator } from "../../src/admission/coordinator.js";
import type { AgentRow } from "../../src/db/agents.js";
import {
  ActiveGenerations,
  type ActiveGenerationsDatabase,
  type InstanceRef,
} from "../../src/generation/active-generations.js";
import { AgentDisabledError, CapacityConflictError, ConflictError } from "../../src/generation/errors.js";
import { asInstanceId } from "../../src/lib/instance-ids.js";
import { UNLIMITED, type OrgPolicy } from "../../src/policy/index.js";
import { endsNow } from "../helpers/event.js";
import { agentRow } from "../helpers/generation.js";

// Phase 2 of agent instances: the claim protocol, holds, and the lifecycle lock that generations
// and maintenance share. Two instances of agent a_1 sit on mach_1.

const PRIMARY: InstanceRef = {
  agentId: "a_1",
  instanceId: "a_1",
  guildId: "guild_1",
  machineId: "mach_1",
};
const SECOND: InstanceRef = { ...PRIMARY, instanceId: "ai_2" };
const OTHER: InstanceRef = {
  agentId: "a_2",
  instanceId: "a_2",
  guildId: "guild_1",
  machineId: "mach_2",
};

type Pause = (step: string) => Promise<void>;

/** A database whose reads can be paused at each step of revalidation. */
function database(
  options: { blocked?: boolean; pause?: Pause | undefined; state?: string } = {},
): ActiveGenerationsDatabase {
  const pause = options.pause ?? (async () => undefined);
  return {
    getAgent: (async (agentId: string, instanceId?: string) => {
      await pause("getAgent");
      const seat = [PRIMARY, SECOND, OTHER].find(
        (row) => row.agentId === agentId && row.instanceId === (instanceId ?? agentId),
      );
      if (!seat) return null;
      return agentRow({
        id: seat.agentId,
        instance_id: asInstanceId(seat.instanceId),
        instance_state: (options.state ?? "ready") as AgentRow["instance_state"],
        machine_id: seat.machineId!,
        guild_id: seat.guildId,
        org_id: "org_1",
      });
    }) as never,
    getOpenBlockingIssue: (async () => {
      await pause("blocking");
      return options.blocked ? { summary: "login expired" } : null;
    }) as never,
    listInstances: (async () => []) as never,
    countActiveRunsByInstance: (async () => new Map()) as never,
  };
}

function policy(maxConcurrentRuns: number | null = null, pause?: Pause): OrgPolicy {
  return {
    async standing() {
      await pause?.("policy");
      return { limits: { ...UNLIMITED, maxConcurrentRuns }, blocked: null };
    },
  };
}

function generations(
  options: { db?: ActiveGenerationsDatabase; max?: number | null; pause?: Pause | undefined } = {},
) {
  const admission = new AdmissionCoordinator();
  const active = new ActiveGenerations(
    options.db ?? database({ pause: options.pause }),
    admission,
    policy(options.max ?? null, options.pause),
  );
  return { active, admission };
}

test("a claim takes the first available instance; a second claim takes the next; none left is the busy outcome", () => {
  const { active } = generations();
  const first = active.claim([PRIMARY, SECOND], "r_1");
  const second = active.claim([PRIMARY, SECOND], "r_2");
  assert.deepEqual([first?.instanceId, second?.instanceId], ["a_1", "ai_2"]);
  assert.equal(active.claim([PRIMARY, SECOND], "r_3"), null);
  assert.throws(() => active.claim([PRIMARY, SECOND], "r_1"), ConflictError);
  active.release(first!);
  active.release(first!);
  assert.equal(active.claim([PRIMARY, SECOND], "r_3")?.instanceId, "a_1");
});

test("two instances of one agent generate at once and end in either order with exact slot counts", async () => {
  for (const order of [
    ["r_1", "r_2"],
    ["r_2", "r_1"],
  ] as const) {
    const { active, admission } = generations({ max: 2 });
    assert.equal(await active.start("r_1", "a_1", "a_1"), "mach_1");
    assert.equal(await active.start("r_2", "a_1", "ai_2"), "mach_1");
    assert.equal(admission.orgCount("org_1"), 2);
    assert.deepEqual([active.instanceOf("r_1"), active.instanceOf("r_2")], ["a_1", "ai_2"]);
    assert.deepEqual([active.orgOf("r_1"), active.orgOf("r_2")], ["org_1", "org_1"]);
    await assert.rejects(
      active.start("r_3", "a_1", "ai_2"),
      ConflictError,
      "a claimed instance takes no third run",
    );
    active.end(order[0]);
    assert.equal(admission.orgCount("org_1"), 1);
    assert.ok(active.isMachineBusy("mach_1"), "the other instance keeps the machine busy");
    active.end(order[1]);
    assert.equal(admission.orgCount("org_1"), 0);
    assert.ok(!active.isMachineBusy("mach_1"));
    assert.ok(!active.isAgentBusy("a_1"));
  }
});

test("the plan cap refuses the second instance and leaves no slot or claim behind", async () => {
  const { active, admission } = generations({ max: 1 });
  await active.start("r_1", "a_1", "a_1");
  await assert.rejects(active.start("r_2", "a_1", "ai_2"), ConflictError);
  assert.equal(admission.orgCount("org_1"), 1);
  assert.ok(!active.isInstanceBusy(SECOND));
  active.end("r_1");
  await active.start("r_2", "a_1", "ai_2");
  assert.equal(admission.orgCount("org_1"), 1);
});

test("a generation the plan's concurrent runs refuse is logged with its instance, and nothing private", async () => {
  const { active } = generations({ max: 1 });
  await active.start("r_1", "a_1", "a_1");
  const lines = await captureLogLines(async () => {
    await assert.rejects(active.start("r_2", "a_2", "a_2"), ConflictError);
  });
  const refused = lines.filter((line) => line.operation === "generation.admit");
  assert.deepEqual(
    refused.map((line) => [line.level, line.agent_id, line.instance_id, line.run_id, line.message]),
    [["info", "a_2", "a_2", "r_2", "generation refused: the plan's concurrent runs are taken"]],
  );
  assert.deepEqual(
    Object.keys(refused[0]!).filter((key) => !["timestamp", "level", "message", "traceback"].includes(key) && refused[0]![key] !== null),
    ["run_id", "agent_id", "operation", "instance_id"],
    "ids and the operation only",
  );
  active.end("r_1");
});

test("a failure at each step before begin leaves no slot taken and the instance free", async () => {
  for (const options of [{ blocked: true }, { state: "removing" }]) {
    const admission = new AdmissionCoordinator();
    const active = new ActiveGenerations(database(options), admission, policy(2));
    await assert.rejects(
      active.start("r_1", "a_1", "ai_2"),
      options.blocked ? AgentDisabledError : ConflictError,
    );
    assert.equal(admission.orgCount("org_1"), 0);
    assert.ok(!active.isAgentBusy("a_1"));
    assert.ok(!active.isGenerating("r_1"));
  }
  // A claim released after revalidation took the slot gives the slot back.
  const { active, admission } = generations({ max: 2 });
  const claim = active.claim([SECOND], "r_1")!;
  await active.revalidate(claim);
  assert.equal(admission.orgCount("org_1"), 1);
  active.release(claim);
  assert.equal(admission.orgCount("org_1"), 0);
  assert.throws(() => active.begin(claim), ConflictError, "a released claim never begins");
});

test("at every await of admission a competing hold either wins whole or loses whole", async () => {
  for (const step of ["getAgent", "blocking", "policy"]) {
    for (const hold of ["instance", "agent", "guild"] as const) {
      let gate: (() => void) | null = null;
      let reached: (() => void) | null = null;
      const atStep = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const pause: Pause = async (name) => {
        if (name === step && gate === null) {
          await new Promise<void>((resolve) => {
            gate = resolve;
            reached!();
          });
        }
      };
      const { active, admission } = generations({ pause, max: 4 });
      const starting = active.start("r_1", "a_1", "ai_2").then(
        () => "begun",
        (error: unknown) => (error instanceof ConflictError ? "refused" : String(error)),
      );
      await atStep;
      const take = () => {
        if (hold === "instance") active.holdInstance("ai_2");
        else if (hold === "agent") active.holdAgent("a_1");
        else active.holdGuild("guild_1", ["a_1"]);
      };
      // getAgent runs before the claim; the later steps run with the claim taken.
      let held = false;
      try {
        take();
        held = true;
      } catch {
        held = false;
      }
      (gate as unknown as () => void)();
      const outcome = await starting;
      const label = `${hold} hold at ${step}`;
      if (held) {
        assert.equal(outcome, "refused", `${label}: no generation runs under a hold`);
        assert.ok(!active.isGenerating("r_1"), label);
        assert.equal(admission.orgCount("org_1"), 0, label);
      } else {
        assert.equal(outcome, "begun", `${label}: a refused hold leaves the generation whole`);
        assert.ok(active.isGenerating("r_1"), label);
        assert.equal(admission.orgCount("org_1"), 1, label);
      }
      assert.equal(
        active.isAgentGenerating("a_1"),
        active.isGenerating("r_1"),
        `${label}: generating only with a claim`,
      );
    }
  }
});

test("holds: an instance hold leaves its sibling claimable, an agent hold covers every instance, a guild hold every member", () => {
  const { active } = generations();
  active.holdInstance("ai_2");
  const first = active.claim([SECOND, PRIMARY], "r_1");
  assert.equal(first?.instanceId, "a_1");
  assert.throws(() => active.holdAgent("a_1"), /already generating/);
  assert.throws(() => active.holdInstance("a_1"), /already generating/);
  active.release(first!);
  active.releaseInstance("ai_2");
  active.holdAgent("a_1");
  assert.equal(active.claim([PRIMARY, SECOND], "r_2"), null);
  assert.ok(active.isAgentHeld("a_1"));
  const other = active.claim([OTHER], "r_3");
  assert.equal(other?.instanceId, "a_2", "another agent keeps working");
  assert.throws(() => active.holdGuild("guild_1", ["a_2"]), /already generating/);
  active.releaseAgent("a_1");
  active.release(other!);
  active.holdGuild("guild_1", ["a_1", "a_2"]);
  assert.equal(active.claim([SECOND], "r_4"), null);
  active.releaseGuild("guild_1", ["a_1", "a_2"]);
  assert.equal(active.claim([SECOND], "r_4")?.instanceId, "ai_2");
});

test("a claim for a schedule reserves it until the generation ends", async () => {
  const { active } = generations();
  const claim = active.claim([PRIMARY, SECOND], "r_1", "sch_1");
  assert.ok(claim);
  assert.equal(
    active.claim([PRIMARY, SECOND], "r_2", "sch_1"),
    null,
    "one run of a schedule at a time",
  );
  assert.equal(
    active.claim([PRIMARY, SECOND], "r_2", "sch_2")?.instanceId,
    "ai_2",
    "another schedule runs beside it",
  );
  active.release(claim);
  assert.ok(active.claim([PRIMARY], "r_3", "sch_1"));
});

test("lifecycle locks: exclusive operations on one agent run one after the other; shared ones together", async () => {
  const { active } = generations();
  const order: string[] = [];
  const work = (name: string, ms: number) => async () => {
    order.push(`${name}+`);
    await new Promise((resolve) => setTimeout(resolve, ms));
    order.push(`${name}-`);
  };
  await Promise.all([
    active.withLifecycle("a_1", "exclusive", work("add", 20)),
    active.withLifecycle("a_1", "exclusive", work("remove", 5)),
    active.withLifecycle("a_2", "exclusive", work("other", 5)),
  ]);
  assert.deepEqual(
    order.filter((step) => !step.startsWith("other")),
    ["add+", "add-", "remove+", "remove-"],
  );
  assert.ok(
    order.indexOf("other+") < order.indexOf("add-"),
    "another agent's operation does not wait",
  );
  order.length = 0;
  const unlock = await active.lockLifecycle("a_1", "shared");
  const browser = active.withLifecycle("a_1", "shared", work("browser", 1));
  const rename = active.withLifecycle("a_1", "exclusive", work("rename", 1));
  await browser;
  assert.deepEqual(
    order,
    ["browser+", "browser-"],
    "a shared lock runs beside another; an exclusive one waits",
  );
  unlock();
  unlock();
  await rename;
  assert.deepEqual(order.slice(2), ["rename+", "rename-"]);
});

/** The refusal of `runId` on the seat by a full plan. */
async function capacityRefusal(active: ActiveGenerations, runId: string, seat: InstanceRef): Promise<CapacityConflictError> {
  const claim = active.claim([seat], runId);
  assert.ok(claim);
  try {
    await active.revalidate(claim);
  } catch (error) {
    assert.ok(error instanceof CapacityConflictError);
    return error;
  }
  assert.fail("the full plan admitted the generation");
}

test("claims a full plan refuses do not end each other's wait for a slot; the slot's release ends both", async () => {
  const { active, admission } = generations({ max: 1 });
  await active.start("r_1", "a_1", "a_1");
  const first = await capacityRefusal(active, "r_2", SECOND);
  const second = await capacityRefusal(active, "r_3", OTHER);
  assert.ok(first instanceof ConflictError);
  assert.equal(second.slotReleases, first.slotReleases, "a refused claim's release gives no slot back");
  const waits = [first, second].map((refusal) => admission.waitForSlotRelease(refusal.slotReleases));
  assert.deepEqual(await Promise.all(waits.map(endsNow)), [false, false]);
  active.end("r_1");
  assert.deepEqual(await Promise.all(waits.map(endsNow)), [true, true]);
});

test("a slot a conversation gives back ends the wait of a generation the plan refused", async () => {
  const { active, admission } = generations({ max: 1 });
  await admission.acquire("studio", "s_1", "org_1", 1);
  const refusal = await capacityRefusal(active, "r_1", PRIMARY);
  const waiting = admission.waitForSlotRelease(refusal.slotReleases);
  assert.equal(await endsNow(waiting), false);
  admission.release("studio", "s_1");
  assert.equal(await endsNow(waiting), true);
});

test("an instance slot already held refuses the generation as a conflict that is not one of capacity", async () => {
  const { active, admission } = generations({ max: 2 });
  await admission.acquire("agent", "a_1", "org_1", 2);
  await assert.rejects(
    active.start("r_1", "a_1", "a_1"),
    (error) => error instanceof ConflictError && !(error instanceof CapacityConflictError),
  );
});

test("releasing a claimed instance wakes whoever waits for a lock release", async () => {
  const { active } = generations();
  const claim = active.claim([PRIMARY], "r_1");
  assert.ok(claim);
  const seen = active.lockGeneration;
  const waiting = active.waitForLockRelease(seen);
  assert.equal(await endsNow(waiting), false);
  active.release(claim);
  assert.equal(active.lockGeneration, seen + 1);
  assert.equal(await endsNow(waiting), true);
});
