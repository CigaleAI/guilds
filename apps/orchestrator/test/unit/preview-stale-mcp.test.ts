import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { repoRoot } from "../../src/lib/paths.js";
import { McpSession } from "../../src/mcp/session.js";
import { tempDir } from "../helpers/env.js";
import { startStaleMcp, type StaleMcp } from "../helpers/stale-mcp.js";

/** `wants_stale_mcp` as scripts/preview-stack.sh defines it; the script itself starts a preview. */
function readWantsFunction(): string {
  const script = readFileSync(path.join(repoRoot(import.meta.url), "scripts/preview-stack.sh"), "utf8");
  const found = /^wants_stale_mcp\(\) \{\n[\s\S]*?\n\}$/m.exec(script);
  assert.ok(found, "scripts/preview-stack.sh defines wants_stale_mcp");
  return found[0];
}

/** The path of a workflow event of a pull request with these labels. */
function writeLabelEvent(labels: string[]): string {
  const file = path.join(tempDir("guilds-preview-event-"), "event.json");
  writeFileSync(file, JSON.stringify({ pull_request: { labels: labels.map((name) => ({ name })) } }));
  return file;
}

/** Whether a preview started with `env` carries the stale connector. */
function wantsStaleMcp(env: Record<string, string>): boolean {
  const script = `set -euo pipefail\n${readWantsFunction()}\nif wants_stale_mcp; then echo yes; else echo no; fi`;
  const { status, stdout, stderr } = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
  assert.equal(status, 0, stderr);
  assert.equal(stderr, "");
  return stdout.trim() === "yes";
}

const LABELLED = ["preview", "preview-stale-mcp"];

test("a_preview_carries_the_stale_connector_when_its_pull_request_has_the_label", () => {
  assert.equal(wantsStaleMcp({ GITHUB_EVENT_PATH: writeLabelEvent(LABELLED) }), true);
});

test("a_preview_without_the_label_or_without_an_event_leaves_the_stale_connector_out", () => {
  assert.equal(wantsStaleMcp({ GITHUB_EVENT_PATH: writeLabelEvent(["preview", "preview-fake-mcp"]) }), false);
  assert.equal(wantsStaleMcp({ GITHUB_EVENT_PATH: writeLabelEvent([]) }), false);
  assert.equal(wantsStaleMcp({ GITHUB_EVENT_PATH: "/nonexistent/event.json" }), false);
  assert.equal(wantsStaleMcp({}), false);
});

test("preview_stale_mcp_decides_over_the_label", () => {
  const labelled = writeLabelEvent(LABELLED);
  assert.equal(wantsStaleMcp({ PREVIEW_STALE_MCP: "0", GITHUB_EVENT_PATH: labelled }), false);
  assert.equal(wantsStaleMcp({ PREVIEW_STALE_MCP: "", GITHUB_EVENT_PATH: labelled }), false);
  assert.equal(wantsStaleMcp({ PREVIEW_STALE_MCP: "1" }), true);
});

const SECRET = "stale_unit";
let stale: StaleMcp;

before(async () => {
  stale = await startStaleMcp(SECRET);
});

after(() => stale.close());

function sessionFor(token: string): McpSession {
  return new McpSession(stale.url, { Authorization: `Bearer ${token}` });
}

for (const tester of ["dev", "lead", "emmanuel"]) {
  test(`the_stale_connector_lists_the_kept_and_the_new_tool_for_${tester}`, async () => {
    const listed = await sessionFor(`${SECRET}.${tester}`).listTools();
    assert.deepEqual(
      listed.map((tool) => [tool.name, tool.annotations]),
      [["test_kept", { readOnlyHint: true }], ["test_new", { destructiveHint: true }]],
    );
  });

  test(`the_stale_connector_lists_the_private_tools_of_${tester}_for_the_private_login_alone`, async () => {
    const listed = await sessionFor(`${SECRET}.${tester}.private`).listTools();
    assert.deepEqual(
      listed.map((tool) => tool.name),
      [`test_private_${tester}_notes`, `test_private_${tester}_files`],
    );
  });
}

test("the_stale_connector_refuses_a_token_it_did_not_give", async () => {
  await assert.rejects(sessionFor("stale_other.dev").listTools(), /mcp 401/);
});

test("the_stale_connector_answers_a_call_with_fixed_text", async () => {
  assert.equal(await sessionFor(`${SECRET}.dev`).callTool("test_kept", {}), "The test server answered this call.");
});
