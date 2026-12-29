import assert from "node:assert/strict";
import { test } from "node:test";
import { TimeoutError, within } from "../../src/lib/within.js";

test("work that ends in time gives its value or its error, and work that does not is left", async () => {
  assert.equal(await within(Promise.resolve(1), 1000, "a read"), 1);
  await assert.rejects(within(Promise.reject(new Error("broken")), 1000, "a read"), /broken/);
  const hung = new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("late")), 30));
  await assert.rejects(within(hung, 10, "a read"), (error) =>
    error instanceof TimeoutError && error.message === "a read took more than 0.01 seconds");
  await hung.catch(() => undefined);
});
