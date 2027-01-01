import assert from "node:assert/strict";
import { test } from "node:test";
import type { DueRunWake, RunWakeRow } from "../../src/db/wakes.js";
import type { InstanceSeat } from "../../src/generation/active-generations.js";
import type { ActiveGenerations } from "../../src/generation/active-generations.js";
import { AgentDisabledError, ConflictError } from "../../src/generation/errors.js";
import type { RunEventBus } from "../../src/generation/events.js";
import {
  RunWakes,
  type RunWakesDatabase,
  type WakeFiringQueries,
} from "../../src/generation/wakes.js";
import { logWriter } from "../../src/observability/log.js";
import { wakeUserMessage } from "../../src/wakes/message.js";
import { wakeUpsLeft } from "../../src/wakes/rules.js";
import { Wakes } from "../../src/wakes/service.js";
import { runSnapshot } from "../helpers/generation.js";

const NOW = "2026-11-05T14:12:30.000Z";

function wakeRow(overrides: Partial<RunWakeRow> = {}): RunWakeRow {
  return {
    id: "wk_1",
    run_id: "r_1",
    agent_id: "a_1",
    due_at: "2026-11-05T14:12:11.000Z",
    message: "check deploy 4812",
    state: "pending",
    cancel_reason: null,
    set_tool_call_id: "call_1",
    created_at: "2026-11-05T14:02:11.000Z",
    fired_at: null,
    ...overrides,
  };
}

function runRow(id: string) {
  const now = new Date(NOW).toISOString();
  return {
    id,
    agent_id: "a_1",
    status: "active" as const,
    kind: "direct" as const,
    config_snapshot: runSnapshot(),
    errors: [],
    created_at: now,
    updated_at: now,
    metadata: {},
    system_prompt_hash: null,
    agent_prompt_hash: null,
    memory_prompt_hash: null,
    group_chat_through_seq: null,
    schedule_id: null,
  };
}

/** A loop's wake-ups over a fake store holding `due`, whose firing transaction `fired` answers. */
function fakeWakes(due: RunWakeRow[], fired: (wakeId: string) => RunWakeRow | null, busyInstances: readonly string[] = []) {
  const calls: string[] = [];
  const inserted: string[] = [];
  let refusal: Error | null = null;
  const tx = {
    markRunWakeFired: async (wakeId: string) => fired(wakeId),
    reopenForWake: async () => false,
    countFiredRunWakes: async () => 1,
    nextGeneration: async () => 2,
    nextSeq: async () => 3,
    insertMessage: async (message: { runId: string; seq: number }) => {
      inserted.push(message.runId);
      return { run_id: message.runId, seq: message.seq };
    },
  } as unknown as WakeFiringQueries;
  const db = {
    getRun: async (runId: string) => runRow(runId),
    nextGeneration: async () => 2,
    listDueRunWakes: async () => due,
    getPendingRunWake: async () => null,
    wakeFiring: async <T>(work: (queries: WakeFiringQueries) => Promise<T>) => work(tx),
  } as unknown as RunWakesDatabase;
  const wakes = new RunWakes({
    db,
    events: {
      recordError: async () => undefined,
      publishCommitted: async (row: { run_id: string; seq: number }) => {
        calls.push(`published ${row.run_id} ${row.seq}`);
      },
    } as unknown as RunEventBus,
    generations: { isInstanceBusy: (seat: InstanceSeat) => busyInstances.includes(seat.instanceId) } as unknown as ActiveGenerations,
    wakes: {
      cancel: async () => null,
      announceFired: async (runId: string) => {
        calls.push(`fired ${runId}`);
      },
    },
    starter: {
      beginGeneration: async (runId: string) => {
        calls.push(`begin ${runId}`);
        if (refusal) {
          throw refusal;
        }
      },
      endGeneration: (runId: string) => {
        calls.push(`end ${runId}`);
      },
      generateInBackground: (runId: string, generation: number) => {
        calls.push(`generate ${runId} ${generation}`);
      },
    },
  });
  return {
    wakes,
    calls,
    inserted,
    conflictOnBegin: () => {
      refusal = new ConflictError("agent is already generating");
    },
    disabledOnBegin: () => {
      refusal = new AgentDisabledError("Gmail login revoked");
    },
  };
}

test("a wake-up no longer pending when its transaction marks it appends nothing and frees the agent", async () => {
  const fake = fakeWakes([wakeRow()], () => null);
  await fake.wakes.fireDueWakes(new Date(NOW));
  assert.deepEqual(fake.calls, ["begin r_1", "end r_1"]);
  assert.deepEqual(fake.inserted, []);
});

test("a wake-up waits only for its run's own instance: a busy sibling instance does not hold it back", async () => {
  const onSecond: DueRunWake = { ...wakeRow({ id: "wake_2", run_id: "r_2" }), instance_id: "a_1_i2" };
  const onPrimary: DueRunWake = { ...wakeRow({ id: "wake_1", run_id: "r_1" }), instance_id: null };
  const fake = fakeWakes([onPrimary, onSecond], () => null, ["a_1"]);
  await fake.wakes.fireDueWakes(new Date(NOW));
  assert.deepEqual(fake.calls, ["begin r_2", "end r_2"], "the primary is busy, so only the second instance's wake-up is tried");
});

test("a wake-up whose agent another generation takes first stays due without a transaction", async () => {
  const fake = fakeWakes([wakeRow()], (wakeId) =>
    wakeRow({ id: wakeId, state: "fired", fired_at: NOW }),
  );
  fake.conflictOnBegin();
  await fake.wakes.fireDueWakes(new Date(NOW));
  assert.deepEqual(fake.calls, ["begin r_1"]);
  assert.deepEqual(fake.inserted, []);
});

test("a wake-up whose agent a blocking issue disables first stays due without a transaction", async () => {
  const fake = fakeWakes([wakeRow()], (wakeId) =>
    wakeRow({ id: wakeId, state: "fired", fired_at: NOW }),
  );
  fake.disabledOnBegin();
  await fake.wakes.fireDueWakes(new Date(NOW));
  assert.deepEqual(fake.calls, ["begin r_1"]);
  assert.deepEqual(fake.inserted, []);
});

test("a wake-up that fails to fire is logged, frees its agent, and the next one still fires", async () => {
  const lines: string[] = [];
  const write = logWriter.write;
  logWriter.write = (chunk: string) => {
    lines.push(chunk);
  };
  const fake = fakeWakes([wakeRow(), wakeRow({ id: "wk_2", run_id: "r_2" })], (wakeId) => {
    if (wakeId === "wk_1") {
      throw new Error("database gone");
    }
    return wakeRow({ id: wakeId, run_id: "r_2", state: "fired", fired_at: NOW });
  });
  try {
    await fake.wakes.fireDueWakes(new Date(NOW));
  } finally {
    logWriter.write = write;
  }
  assert.deepEqual(fake.calls, [
    "begin r_1",
    "end r_1",
    "begin r_2",
    "published r_2 3",
    "fired r_2",
    "generate r_2 2",
  ]);
  assert.match(lines.join(""), /"operation":"wake.fire"/);
});

test("the wake-up message carries when it was set, due and fired, its note, and the wake-ups left", () => {
  const [payload, metadata] = wakeUserMessage(
    wakeRow({ state: "fired", fired_at: NOW }),
    7,
    4,
    true,
  );
  assert.equal(
    payload.content,
    `Wake-up: ${JSON.stringify(
      {
        id: "wk_1",
        set_at: "2026-11-05T14:02:11.000Z",
        due_at: "2026-11-05T14:12:11.000Z",
        fired_at: NOW,
        message: "check deploy 4812",
        wake_ups_left: 7,
      },
      null,
      2,
    )}`,
  );
  assert.deepEqual(metadata, {
    generation: 4,
    source: "wake",
    wake_id: "wk_1",
    reopened_run: true,
  });
});

test("the wake-ups left never go below none", () => {
  assert.equal(wakeUpsLeft(10, 3), 7);
  assert.equal(wakeUpsLeft(2, 5), 0);
});

/** A run's wake-ups over a fake store whose writes answer `row`, and what they publish. */
function publishingWakes(row: RunWakeRow | null) {
  const published: Array<[string, string | null]> = [];
  const wakes = new Wakes({
    db: {
      setRunWake: async () => ({ wake: wakeRow({ id: "wk_new" }), replaced: row }),
      cancelRunWake: async () => row,
      countFiredRunWakes: async () => 0,
    },
    events: {
      publish: async (runId, event, data) => {
        assert.equal(event, "run.wake.changed");
        published.push([runId, data.pending_wake?.id ?? null]);
      },
    },
  });
  return { wakes, published };
}

test("each change of a run's pending wake-up is published with what it leaves", async () => {
  const { wakes, published } = publishingWakes(wakeRow());
  await wakes.set(
    { runId: "r_1", agentId: "a_1", maxWakeUps: 10 },
    { minutes: 5, message: null, toolCallId: "call_1" },
    new Date(NOW),
  );
  await wakes.cancel("r_1", "operator");
  await wakes.announceFired("r_1");
  assert.deepEqual(published, [
    ["r_1", "wk_new"],
    ["r_1", null],
    ["r_1", null],
  ]);
});

test("a cancel that finds no pending wake-up publishes nothing", async () => {
  const { wakes, published } = publishingWakes(null);
  assert.equal(await wakes.cancel("r_1", "agent"), null);
  assert.deepEqual(published, []);
});
