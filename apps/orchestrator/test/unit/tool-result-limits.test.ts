import assert from "node:assert/strict";
import { test } from "node:test";
import { formatKilobytes } from "../../src/lib/bytes.js";
import { orgToolResultLimitChange, OrgValidationError, validateToolResultMaxBytes } from "../../src/organisations/index.js";
import { assertToolResultLimitAllowed, LimitError, OPEN_POLICY, toolResultCeiling } from "../../src/policy/index.js";
import {
  isCatalogNativeTool,
  limitCatalogKind,
  toolResultFloor,
  toolResultLimitChange,
  ToolResultLimitError,
  validateToolResultLimit,
} from "../../src/tool-result-limits/index.js";
import { limitedPolicy } from "../helpers/policy.js";

const KB = 1024;

test("the policy's ceiling on a tool result limit is 256 KB when unsaid, and never above it", async () => {
  assert.equal(toolResultCeiling({}), 256 * KB);
  assert.equal(toolResultCeiling({ maxToolResultBytes: 128 * KB }), 128 * KB);
  assert.equal(toolResultCeiling({ maxToolResultBytes: 1024 * KB }), 256 * KB);
  await assertToolResultLimitAllowed(OPEN_POLICY, "org_1", 256 * KB);
  await assertToolResultLimitAllowed(limitedPolicy({ maxToolResultBytes: 128 * KB }), "org_1", 128 * KB);
  await assert.rejects(
    assertToolResultLimitAllowed(limitedPolicy({ source: "plan", maxToolResultBytes: 128 * KB }), "org_1", 128 * KB + 1),
    (error: unknown) => error instanceof LimitError && error.status === 409 && error.message === "plan limit reached: tool result bytes",
  );
});

test("an organisation's limit is a whole number of bytes from 64 KB to 256 KB", () => {
  assert.equal(validateToolResultMaxBytes(64 * KB), 64 * KB);
  assert.equal(validateToolResultMaxBytes(256 * KB), 256 * KB);
  for (const refused of [64 * KB - 1, 256 * KB + 1, 70_000.5, Number.NaN]) {
    assert.throws(() => validateToolResultMaxBytes(refused), OrgValidationError);
  }
});

test("a native tool's limit goes up from 64 KB, and a connector's and a connector tool's down to 4 KB", () => {
  assert.equal(toolResultFloor("native_tool"), 64 * KB);
  assert.equal(toolResultFloor("mcp"), 4 * KB);
  assert.equal(toolResultFloor("mcp_tool"), 4 * KB);
  assert.equal(validateToolResultLimit("mcp", 4 * KB), 4 * KB);
  assert.equal(validateToolResultLimit("native_tool", 256 * KB), 256 * KB);
  const refused = (error: unknown) => error instanceof ToolResultLimitError && error.status === 422;
  assert.throws(() => validateToolResultLimit("native_tool", 32 * KB), refused);
  assert.throws(() => validateToolResultLimit("mcp_tool", 4 * KB - 1), refused);
  assert.throws(() => validateToolResultLimit("mcp", 256 * KB + 1), refused);
  assert.throws(() => validateToolResultLimit("mcp", 8000.5), refused);
});

test("a limit is set for a catalog entry alone", () => {
  assert.equal(limitCatalogKind("mcp_tool"), "mcp_tool");
  assert.throws(() => limitCatalogKind("script"), (error: unknown) => error instanceof ToolResultLimitError && error.status === 404);
  assert.equal(isCatalogNativeTool("note_get"), true);
  assert.equal(isCatalogNativeTool("browse"), false);
  assert.equal(isCatalogNativeTool("report_issue"), false);
});

test("a change of a limit is logged once with what it set, and a write that changes nothing logs nothing", () => {
  const key = { org_id: "org_1", catalog_kind: "mcp" as const, catalog_id: "mcp_notion" };
  assert.deepEqual(toolResultLimitChange(key, null, 8 * KB), {
    orgId: "org_1",
    targetKind: "tool_result_limit",
    targetId: "mcp_notion",
    operation: "create",
    summary: "Set the tool result limit of connector mcp_notion to 8 KB",
  });
  assert.equal(toolResultLimitChange(key, 8 * KB, 5000)?.operation, "update");
  assert.equal(toolResultLimitChange(key, 8 * KB, 5000)?.summary, "Set the tool result limit of connector mcp_notion to 5000 bytes");
  assert.equal(toolResultLimitChange(key, 8 * KB, null)?.operation, "delete");
  assert.equal(toolResultLimitChange(key, 8 * KB, 8 * KB), null);
  assert.equal(orgToolResultLimitChange("org_1", 64 * KB, null), null);
  assert.equal(orgToolResultLimitChange("org_1", 64 * KB, 64 * KB), null);
  assert.equal(orgToolResultLimitChange("org_1", 64 * KB, 128 * KB)?.targetId, "org_1");
  assert.equal(formatKilobytes(65536), "64 KB");
});
