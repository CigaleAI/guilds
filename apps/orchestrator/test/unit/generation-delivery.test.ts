import type { ScheduleOccurrence } from "../../src/db/runs.js";
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { DeliveryBusyError } from "../../src/groupchat/delivery.js";
import { generationLive } from "../../src/generation/completion.js";
import { RunRequestError } from "../../src/generation/errors.js";
import { nextRunAt } from "../../src/schedules/cron.js";
import { tempDir } from "../helpers/env.js";
import {
  agentRow,
  completionReply,
  FakeSandboxes,
  guildDb,
  guildNotes,
  makeLoop,
  scheduleRow,
  seededLoop,
} from "../helpers/generation.js";
import { restoreBindings, waitTask } from "../helpers/generation-suite.js";

const live = generationLive;

after(restoreBindings);

describe("generation delivery", { concurrency: 1 }, () => {
  test("add_message_rejects_group_runs", async () => {
    const { loop, db } = await seededLoop();
    db.run = {
      id: "r_group",
      agent_id: "a_1",
      status: "active",
      kind: "group",
      config_snapshot: {},
      errors: [],
      metadata: {},
      created_at: new Date(),
      updated_at: new Date(),
    };
    await assert.rejects(() => loop.addMessage("r_group", "hello"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /group-triggered/);
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("add_message_rejects_schedule_runs", async () => {
    const { loop, db } = await seededLoop();
    db.run = {
      id: "r_sched",
      agent_id: "a_1",
      status: "active",
      kind: "schedule",
      config_snapshot: {},
      errors: [],
      metadata: {},
      created_at: new Date(),
      updated_at: new Date(),
    };
    await assert.rejects(() => loop.addMessage("r_sched", "hello"), (error: unknown) => {
      assert.ok(error instanceof RunRequestError);
      assert.match(error.detail, /schedule-triggered/);
      assert.equal(error.status, 409);
      return true;
    });
  });

  test("deliver_schedule_run_inserts_wake_message", async () => {
    const { loop, db } = await seededLoop();
    const started: Array<[string, number]> = [];
    loop.generateInBackground = (runId, generation) => {
      started.push([runId, generation]);
    };
    await loop.runs.deliverScheduleRun(
      scheduleRow({ instruction: "Check the shared notes." }),
    );
    assert.deepEqual(started, [[String(db.create_args?.run_id), 1]]);
    assert.ok(loop.isAgentBusy("a_1"));
    assert.equal(db.run?.kind, "schedule");
    assert.deepEqual(
      db.messages.map((row) => (row.metadata as Record<string, unknown>).source),
      ["system", "schedule"],
    );
    const user = db.messages.filter((row) => (row.payload as Record<string, unknown>).role === "user");
    assert.equal(user.length, 1);
    assert.ok(String((user[0]?.payload as Record<string, unknown>).content).startsWith("Schedule wake-up: "));
    assert.ok(String((user[0]?.payload as Record<string, unknown>).content).includes("Check the shared notes."));
    assert.equal((user[0]?.metadata as Record<string, unknown>).source, "schedule");
    const names = (
      (db.run?.config_snapshot as { tools: Array<{ function: { name: string } }> }).tools ?? []
    ).map((item) => item.function.name);
    assert.ok(names.includes("group_post"));
    assert.ok(names.includes("report_issue"));
    assert.ok(names.includes("script_create"));
    assert.ok(!names.includes("routines_create_cron"));
    assert.ok(!names.includes("routines_create_window"));
  });

  test("schedule_delivery_reserves_agent_before_insert_and_releases_on_failure", async () => {
    const { loop, db } = await seededLoop();
    const busyDuringInsert: boolean[] = [];
    db.createScheduleRun = async () => {
      busyDuringInsert.push(loop.isAgentBusy("a_1"));
      throw new Error("insert failed");
    };
    await assert.rejects(
      () =>
        loop.runs.deliverScheduleRun(
          scheduleRow({ instruction: "Check the shared notes." }),
        ),
      /insert failed/,
    );
    assert.deepEqual(busyDuringInsert, [true]);
    assert.ok(!loop.isAgentBusy("a_1"));
    assert.equal(db.run, null);
  });

  test("schedule_delivery_is_busy_when_agent_taken_during_prompt_load", async () => {
    const { loop, db } = await seededLoop();
    const original = db.listGroupMessages.bind(db);
    db.listGroupMessages = async (...args) => {
      await loop.beginGeneration("r_other", "a_1");
      return original(...args);
    };
    await assert.rejects(
      () =>
        loop.runs.deliverScheduleRun(
          scheduleRow({ instruction: "Check the shared notes." }),
        ),
      (error: unknown) => error instanceof DeliveryBusyError,
    );
    assert.equal(db.run, null);
  });

  test("fire_due_skips_busy_agent_without_advancing", async () => {
    const { loop, db } = await seededLoop();
    db.due_schedules = [scheduleRow()];
    loop.generations.holdAgent("a_1");
    loop.runs.deliverScheduleRun = async () => {
      throw new Error("should not fire");
    };
    await loop.runs.fireDueSchedules(new Date());
    assert.deepEqual(db.fired, []);
  });

  test("fire_due_advances_after_start", async () => {
    const { loop, db } = await seededLoop();
    const now = new Date("2026-09-12T16:00:00Z");
    db.due_schedules = [scheduleRow()];
    const occurrences: Array<ScheduleOccurrence | undefined> = [];
    loop.runs.deliverScheduleRun = async (row, _runId, occurrence) => {
      db.delivered = row.id;
      occurrences.push(occurrence);
    };
    await loop.runs.fireDueSchedules(now);
    assert.equal(db.delivered, "sch_1");
    // The occurrence's run advances the schedule as it is created, so the tick does not.
    assert.deepEqual(db.fired, []);
    assert.equal(occurrences[0]?.scheduledFor.getTime(), new Date(scheduleRow().next_run_at).getTime());
    assert.equal(occurrences[0]?.firedAt.getTime(), now.getTime());
    assert.equal(occurrences[0]?.next.at.getTime(), nextRunAt(now, "*/30 * * * *").getTime());
  });

  test("delete_guild_blocks_new_runs_while_deleting", async () => {
    const db = guildDb(["a_1"]);
    db.getAgent = async () => agentRow({ guild_name: "research", org_slug: "acme" });
    const notes = guildNotes();
    const tmp = tempDir("guilds-gen-");
    const loop = makeLoop(db, notes, tmp, new FakeSandboxes());
    notes.deleteGuild = async () => {
      try {
        await loop.runs.createRun("a_1", null);
      } catch (error) {
        if (error instanceof RunRequestError) {
          notes.rejected = error;
        }
      }
    };
    await loop.deleteGuild("guild_1");
    assert.ok(notes.rejected);
    assert.equal(notes.rejected.status, 409);
    assert.match(notes.rejected.detail, /being deleted/);
  });

  test("schedule_wake_finishes_without_memory_write", async () => {
    restoreBindings();
    const { loop, db } = await seededLoop();
    let calls = 0;
    live.streamCompletion = async function* replies() {
      calls += 1;
      yield ["done", completionReply("checked")];
    };
    await loop.runs.deliverScheduleRun(scheduleRow({ instruction: "check inbox" }));
    await waitTask(loop, String(db.run?.id));
    assert.equal(calls, 1);
    assert.ok(!db.messages.some((row) => (row.metadata as Record<string, unknown>).source === "memory"));
    restoreBindings();
  });
});
