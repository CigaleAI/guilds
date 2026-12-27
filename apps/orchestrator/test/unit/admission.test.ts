import assert from "node:assert/strict";
import { test } from "node:test";
import { AdmissionCapacityError, AdmissionConflictError, AdmissionCoordinator } from "../../src/admission/coordinator.js";
import { endsNow } from "../helpers/event.js";

test("admission counts agent and studio workloads against the same org ceiling", async () => {
  const admission = new AdmissionCoordinator();
  await admission.acquire("agent", "a_1", "org_1", 2);
  await admission.acquire("studio", "stu_1", "org_1", 2);
  await assert.rejects(
    () => admission.acquire("studio", "stu_2", "org_1", 2),
    (error: unknown) => error instanceof AdmissionConflictError && error.message.includes("concurrent"),
  );
  assert.equal(admission.isBusy("agent", "a_1"), true);
  assert.equal(admission.isBusy("studio", "stu_1"), true);
  assert.equal(admission.isBusy("agent", "stu_1"), false);
  admission.release("studio", "stu_1");
  await admission.acquire("studio", "stu_2", "org_1", 2);
  assert.equal(admission.orgCount("org_1"), 2);
});

test("the same studio session cannot acquire twice", async () => {
  const admission = new AdmissionCoordinator();
  await admission.acquire("studio", "stu_1", "org_1");
  await assert.rejects(
    () => admission.acquire("studio", "stu_1", "org_1"),
    (error: unknown) =>
      error instanceof AdmissionConflictError && error.message === "studio session is already generating",
  );
});

/** The refusal of a slot for the agent in org_1, whose plan allows `max` generations. */
async function refusalOf(admission: AdmissionCoordinator, id: string, max?: number): Promise<AdmissionConflictError> {
  try {
    await admission.acquire("agent", id, "org_1", max);
  } catch (error) {
    assert.ok(error instanceof AdmissionConflictError);
    return error;
  }
  assert.fail("the slot was granted");
}

/** The refusal of a slot for the agent in org_1 by a full plan or box. */
async function capacityRefusalOf(admission: AdmissionCoordinator, id: string, max?: number): Promise<AdmissionCapacityError> {
  const refusal = await refusalOf(admission, id, max);
  assert.ok(refusal instanceof AdmissionCapacityError);
  return refusal;
}

test("a full plan and a full box refuse for capacity, numbered by the slot releases so far", async () => {
  for (const { admission, max } of [
    { admission: new AdmissionCoordinator(), max: 1 },
    { admission: new AdmissionCoordinator(1), max: undefined },
  ]) {
    await admission.acquire("agent", "a_1", "org_1", max);
    assert.equal((await capacityRefusalOf(admission, "a_2", max)).slotReleases, 0);
    admission.release("agent", "a_1");
    await admission.acquire("agent", "a_1", "org_1", max);
    assert.equal((await capacityRefusalOf(admission, "a_2", max)).slotReleases, 1);
  }
});

test("a workload that already holds its slot is not refused for capacity, even at the limit", async () => {
  const admission = new AdmissionCoordinator(1);
  await admission.acquire("agent", "a_1", "org_1", 1);
  assert.equal((await refusalOf(admission, "a_1", 1)) instanceof AdmissionCapacityError, false);
});

test("a wait for a slot ends at the next release, not at a refusal or the release of an absent slot", async () => {
  const admission = new AdmissionCoordinator();
  await admission.acquire("agent", "a_1", "org_1", 1);
  const refusal = await capacityRefusalOf(admission, "a_2", 1);
  const waiting = admission.waitForSlotRelease(refusal.slotReleases);
  await capacityRefusalOf(admission, "a_3", 1);
  admission.release("agent", "a_2");
  assert.equal(await endsNow(waiting), false);
  admission.release("agent", "a_1");
  assert.equal(await endsNow(waiting), true);
});

test("a slot released between a refusal and its wait ends the wait at once; one before the refusal does not", async () => {
  const admission = new AdmissionCoordinator();
  await admission.acquire("agent", "a_1", "org_1", 1);
  admission.release("agent", "a_1");
  await admission.acquire("agent", "a_1", "org_1", 1);
  const refusal = await capacityRefusalOf(admission, "a_2", 1);
  assert.equal(await endsNow(admission.waitForSlotRelease(refusal.slotReleases)), false);
  admission.release("agent", "a_1");
  assert.equal(await endsNow(admission.waitForSlotRelease(refusal.slotReleases)), true);
});
