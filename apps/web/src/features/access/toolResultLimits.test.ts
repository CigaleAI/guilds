import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolResultLimits } from "../../api/types/access";
import {
  effectiveLimit,
  fixedLimit,
  limitBytes,
  limitCaption,
  limitKb,
  limitProblem,
  ownLimit,
} from "./toolResultLimits";

const KB = 1024;

const limits: ToolResultLimits = {
  default: 128 * KB,
  limits: [
    { catalog_kind: "native_tool", catalog_id: "note_get", max_bytes: 256 * KB },
    { catalog_kind: "mcp", catalog_id: "mcp_notion", max_bytes: 16 * KB },
    { catalog_kind: "mcp_tool", catalog_id: "notion_fetch", max_bytes: 4 * KB },
  ],
  fixed: [{ catalog_kind: "native_tool", catalog_id: "objective_get", max_bytes: 256 * KB }],
};

test("an item runs under its own limit, then its connector's, then the organisation's", () => {
  assert.deepEqual(effectiveLimit(limits, { kind: "native_tool", id: "note_get" }), {
    maxBytes: 256 * KB,
    source: "tool",
  });
  assert.deepEqual(effectiveLimit(limits, { kind: "native_tool", id: "note_find" }), {
    maxBytes: 128 * KB,
    source: "organisation",
  });
  assert.deepEqual(effectiveLimit(limits, { kind: "mcp", id: "mcp_notion" }), {
    maxBytes: 16 * KB,
    source: "connector",
  });
  assert.deepEqual(effectiveLimit(limits, { kind: "mcp", id: "mcp_github" }), {
    maxBytes: 128 * KB,
    source: "organisation",
  });
  assert.deepEqual(effectiveLimit(limits, { kind: "mcp_tool", id: "notion_fetch" }, "mcp_notion"), {
    maxBytes: 4 * KB,
    source: "tool",
  });
  assert.deepEqual(effectiveLimit(limits, { kind: "mcp_tool", id: "notion_search" }, "mcp_notion"), {
    maxBytes: 16 * KB,
    source: "connector",
  });
  assert.deepEqual(effectiveLimit(limits, { kind: "mcp_tool", id: "github_search" }, "mcp_github"), {
    maxBytes: 128 * KB,
    source: "organisation",
  });
});

test("an item whose cap is fixed runs under that cap, whatever the organisation sets", () => {
  const target = { kind: "native_tool", id: "objective_get" } as const;
  assert.equal(fixedLimit(limits, target), 256 * KB);
  assert.equal(fixedLimit(limits, { kind: "native_tool", id: "note_get" }), null);
  assert.deepEqual(effectiveLimit(limits, target), { maxBytes: 256 * KB, source: "fixed" });
  assert.equal(limitCaption(effectiveLimit(limits, target)), "Results up to 256 KB, fixed for this tool");
});

test("an item's own limit is the one set for its kind and name", () => {
  assert.equal(ownLimit(limits, { kind: "mcp", id: "mcp_notion" }), 16 * KB);
  assert.equal(ownLimit(limits, { kind: "mcp_tool", id: "mcp_notion" }), null);
  assert.equal(ownLimit(limits, { kind: "native_tool", id: "note_find" }), null);
});

test("a caption says the limit in KB and where it comes from", () => {
  assert.equal(limitCaption({ maxBytes: 64 * KB, source: "organisation" }), "Results up to 64 KB, the organisation's");
  assert.equal(limitCaption({ maxBytes: 16 * KB, source: "connector" }), "Results up to 16 KB, set on the connector");
  assert.equal(limitCaption({ maxBytes: 4 * KB, source: "tool" }), "Results up to 4 KB, set on the tool");
  assert.equal(limitKb(100_000), "97.65625");
});

test("a limit typed in KB is saved in bytes when it is in its kind's range", () => {
  assert.equal(limitBytes("org", "64"), 64 * KB);
  assert.equal(limitBytes("org", "256"), 256 * KB);
  assert.equal(limitBytes("org", "63"), null);
  assert.equal(limitBytes("native_tool", "32"), null);
  assert.equal(limitBytes("mcp", "4"), 4 * KB);
  assert.equal(limitBytes("mcp_tool", "3"), null);
  assert.equal(limitBytes("mcp_tool", "257"), null);
  assert.equal(limitBytes("mcp_tool", ""), null);
  assert.equal(limitBytes("mcp_tool", "abc"), null);
  assert.equal(limitBytes("org", "97.65625"), 100_000, "a stored size that is no whole KB saves as it is");
  assert.equal(limitBytes("org", "64.0001"), null);
  assert.equal(limitProblem("org", "64"), undefined);
  assert.equal(limitProblem("org", "12"), "From 64 to 256 KB.");
  assert.equal(limitProblem("mcp", "1"), "From 4 to 256 KB.");
});
