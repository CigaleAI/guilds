import assert from "node:assert/strict";
import { test } from "node:test";
import { LARGEST_SETTING, numberOrNull, positiveInteger } from "../../src/lib/numbers.js";

const parse = (value: number) => positiveInteger(value, (reason) => new RangeError(`size ${reason}`));

test("a positive integer is taken up to the largest the database stores, and refused with the caller's error past it", () => {
  assert.deepEqual([parse(1), parse(LARGEST_SETTING)], [1, 2_147_483_647]);
  assert.throws(() => parse(LARGEST_SETTING + 1), new RangeError("size must be at most 2147483647"));
  for (const value of [0, -1, 1.5, Number.NaN, Infinity]) {
    assert.throws(() => parse(value), new RangeError("size must be a positive integer"));
  }
});

test("a numeric column is read as a number, and an absent one as null", () => {
  assert.deepEqual([numberOrNull("1.5"), numberOrNull(2), numberOrNull(null), numberOrNull(undefined)], [1.5, 2, null, null]);
});
