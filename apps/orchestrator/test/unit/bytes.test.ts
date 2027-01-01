import assert from "node:assert/strict";
import { test } from "node:test";
import { capBytes } from "../../src/lib/bytes.js";

test("cap_bytes noop when under limit", () => {
  const [text, truncated] = capBytes("hello", 100);
  assert.equal(text, "hello");
  assert.equal(truncated, false);
});

test("capBytes cuts the text to the byte limit and marks the cut", () => {
  const [text, truncated] = capBytes("a".repeat(100), 20);
  assert.equal(text, `${"a".repeat(8)}\n[truncated]`);
  assert.equal(Buffer.byteLength(text, "utf8"), 20);
  assert.equal(truncated, true);
});

test("capBytes drops a character the cut falls inside, so the text stays under the limit", () => {
  for (const character of ["é", "€", "😀"]) {
    for (let lead = 0; lead < 4; lead += 1) {
      const [text, truncated] = capBytes("a".repeat(lead) + character.repeat(40), 32);
      assert.equal(truncated, true);
      assert.ok(Buffer.byteLength(text) <= 32, `${character} after ${lead}: ${Buffer.byteLength(text)} bytes`);
      assert.ok(!text.includes("\uFFFD"), "no character is cut in two");
      assert.ok(text.endsWith("\n[truncated]"));
    }
  }
});
