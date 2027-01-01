import assert from "node:assert/strict";
import { test } from "node:test";
import { generationResultCaps } from "../../src/generation/result-caps.js";
import { OBJECTIVE_TOOLS } from "../../src/seed/catalog.js";
import { toolResultCap } from "../../src/toolbox/result-caps.js";

const KB = 1024;

const mcp = [
  {
    connection_id: "conn_notion",
    server_id: "mcp_notion",
    slug: "notion",
    tools: [
      { name: "notion_search", remote_name: "search" },
      { name: "notion_fetch", remote_name: "fetch" },
      { name: "note_get", remote_name: "note_get" },
    ],
  },
  { connection_id: "conn_github", server_id: "mcp_github", slug: "github", tools: [{ name: "github_list_issues", remote_name: "list_issues" }] },
];

test("a call's cap is its tool's limit, then its connector's, then the organisation's", () => {
  const caps = generationResultCaps(
    {
      organisation: 128 * KB,
      entries: [
        { catalog_kind: "native_tool", catalog_id: "note_get", max_bytes: 256 * KB },
        { catalog_kind: "mcp", catalog_id: "mcp_notion", max_bytes: 16 * KB },
        { catalog_kind: "mcp_tool", catalog_id: "notion_fetch", max_bytes: 4 * KB },
      ],
    },
    mcp,
  );
  assert.equal(toolResultCap(caps, "notion_fetch"), 4 * KB, "a connector tool's own limit wins over its connector's");
  assert.equal(toolResultCap(caps, "notion_search"), 16 * KB, "a connector tool with no limit takes its connector's");
  assert.equal(toolResultCap(caps, "github_list_issues"), 128 * KB, "a tool of a connector with no limit takes the organisation's");
  assert.equal(toolResultCap(caps, "note_get"), 256 * KB, "a name the native registry owns takes the native tool's limit, whatever a connection lists");
  assert.equal(toolResultCap(caps, "note_find"), 128 * KB, "a native tool with no limit takes the organisation's");
  assert.equal(toolResultCap(caps, "script_run"), 128 * KB);
  assert.equal(toolResultCap(caps, "weekly_report"), 128 * KB, "a script offered under its own name takes the organisation's");
  assert.equal(toolResultCap(caps, "browse"), 128 * KB, "a tool the catalog does not hold takes the organisation's");
});

test("a limit for a connector or a connector tool the run does not reach caps nothing", () => {
  const caps = generationResultCaps(
    {
      organisation: 64 * KB,
      entries: [
        { catalog_kind: "mcp", catalog_id: "mcp_linear", max_bytes: 8 * KB },
        { catalog_kind: "mcp_tool", catalog_id: "linear_search", max_bytes: 8 * KB },
      ],
    },
    mcp,
  );
  assert.equal(caps.tools.size, 0);
  assert.equal(toolResultCap(caps, "linear_search"), 64 * KB);
});

test("a native tool a connection lists under its name keeps the organisation's limit when it has none of its own", () => {
  const caps = generationResultCaps(
    { organisation: 64 * KB, entries: [{ catalog_kind: "mcp", catalog_id: "mcp_notion", max_bytes: 8 * KB }] },
    mcp,
  );
  assert.equal(toolResultCap(caps, "note_get"), 64 * KB);
  assert.equal(toolResultCap(caps, "notion_search"), 8 * KB);
});

test("an objective tool's result is cut at the highest cap, whatever limits the run holds", () => {
  const caps = { organisation: 64 * KB, tools: new Map([["objective_get", 96 * KB]]) };
  for (const name of OBJECTIVE_TOOLS) {
    assert.equal(toolResultCap(caps, name), 256 * KB, name);
  }
  assert.equal(toolResultCap(caps, "objective_report"), 64 * KB, "a name that is no objective tool's takes the run's limit");
});
