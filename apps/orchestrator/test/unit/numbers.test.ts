import assert from "node:assert/strict";
import { test } from "node:test";
import { numberOrNull, positiveInteger, positiveIntegerUpTo } from "../../src/lib/numbers.js";

const refuse = (reason: string) => new RangeError(`size ${reason}`);

test("a positive integer is taken, up to a limit when there is one, and refused with the caller's error otherwise", () => {
  assert.equal(positiveInteger(3_000_000_000, refuse), 3_000_000_000);
  assert.deepEqual([positiveIntegerUpTo(10, 1, refuse), positiveIntegerUpTo(10, 10, refuse)], [1, 10]);
  assert.throws(() => positiveIntegerUpTo(10, 11, refuse), new RangeError("size must be at most 10"));
  for (const value of [0, -1, 1.5, Number.NaN, Infinity]) {
    assert.throws(() => positiveInteger(value, refuse), new RangeError("size must be a positive integer"));
    assert.throws(() => positiveIntegerUpTo(10, value, refuse), new RangeError("size must be a positive integer"));
  }
});

test("a numeric column is read as a number, and an absent one as null", () => {
  assert.deepEqual([numberOrNull("1.5"), numberOrNull(2), numberOrNull(null), numberOrNull(undefined)], [1.5, 2, null, null]);
});
