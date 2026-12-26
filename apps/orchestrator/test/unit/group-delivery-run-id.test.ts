import assert from "node:assert/strict";
import { after, test } from "node:test";
import { generationLive } from "../../src/generation/completion.js";
import { fakeStream, seededLoop } from "../helpers/generation.js";

const live = generationLive;
const originalStream = live.streamCompletion;

after(() => {
  live.streamCompletion = originalStream;
});

const DELIVERY = { agentId: "a_1", throughSeq: 1, deliveredThrough: 0, recipients: null };

test("a delivery's run is created under the run id the dispatcher chose", async () => {
  const { loop, db } = await seededLoop();
  live.streamCompletion = fakeStream({ llm_histories: [] }, []);
  await loop.runs.deliverGroupRun({ ...DELIVERY, runId: "r_chosen", interrupted: () => false });
  assert.equal(db.create_args?.run_id, "r_chosen");
  assert.equal(db.run?.status, "completed");
  assert.deepEqual(db.run?.errors ?? [], []);
});

test("an interrupt before admission drops the delivery: no run, no claim", async () => {
  const { loop, db } = await seededLoop();
  live.streamCompletion = fakeStream({ llm_histories: [] }, []);
  await loop.runs.deliverGroupRun({ ...DELIVERY, runId: "r_dropped", interrupted: () => true });
  assert.equal(db.create_args, null);
  assert.equal(db.run, null);
  assert.equal(loop.isAgentBusy("a_1"), false);
});

test("an interrupt that lands while the run is being created cancels it once it is admitted", async () => {
  const { loop, db } = await seededLoop();
  live.streamCompletion = fakeStream({ llm_histories: [] }, []);
  let checks = 0;
  await loop.runs.deliverGroupRun({ ...DELIVERY, runId: "r_raced", interrupted: () => (checks += 1) > 1 });
  assert.equal(checks, 2);
  assert.equal(db.create_args?.run_id, "r_raced");
  const errors = (db.run?.errors ?? []) as Array<{ operation: string }>;
  assert.deepEqual(errors.map((error) => error.operation), ["generation.cancelled"], "the generation stopped on the cancel");
  assert.equal(loop.isAgentBusy("a_1"), false);
});

test("cancelling a run id that names no generating run is a no-op", async () => {
  const { loop } = await seededLoop();
  await loop.cancelRun("r_unknown");
});
