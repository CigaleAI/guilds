import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { repoRoot } from "../../src/lib/paths.js";
import { tempDir } from "../helpers/env.js";

/** The function `name` as scripts/preview-stack.sh defines it; the script itself starts a preview. */
function readWantsFunction(name: string): string {
  const script = readFileSync(
    path.join(repoRoot(import.meta.url), "scripts/preview-stack.sh"),
    "utf8",
  );
  const found = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m").exec(script);
  assert.ok(found, `scripts/preview-stack.sh defines ${name}`);
  return found[0];
}

/** The path of a workflow event of a pull request with these labels. */
function writeLabelEvent(labels: string[]): string {
  const file = path.join(tempDir("guilds-preview-event-"), "event.json");
  writeFileSync(file, JSON.stringify({ pull_request: { labels: labels.map((name) => ({ name })) } }));
  return file;
}

/** Whether the script's function `name` holds for a preview started with `env`. */
function wantsFixture(name: string, env: Record<string, string>): boolean {
  const script = `set -euo pipefail\n${readWantsFunction(name)}\nif ${name}; then echo yes; else echo no; fi`;
  const { status, stdout, stderr } = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
  assert.equal(status, 0, stderr);
  assert.equal(stderr, "");
  return stdout.trim() === "yes";
}

/** Whether a preview started with `env` carries the held instances. */
function wantsInstancesHold(env: Record<string, string>): boolean {
  return wantsFixture("wants_instances_hold", env);
}

const HOLD_LABELLED = ["preview", "preview-instances-hold"];

test("a preview carries the held instances when its pull request carries the label", () => {
  assert.equal(wantsInstancesHold({ GITHUB_EVENT_PATH: writeLabelEvent(HOLD_LABELLED) }), true);
});

test("a preview without the label, or without a workflow event, leaves the held instances out", () => {
  assert.equal(wantsInstancesHold({ GITHUB_EVENT_PATH: writeLabelEvent(["preview", "preview-stale-mcp"]) }), false);
  assert.equal(wantsInstancesHold({ GITHUB_EVENT_PATH: writeLabelEvent([]) }), false);
  assert.equal(wantsInstancesHold({ GITHUB_EVENT_PATH: "/nonexistent/event.json" }), false);
  assert.equal(wantsInstancesHold({}), false);
});

test("PREVIEW_INSTANCES_HOLD decides over the label", () => {
  const labelled = writeLabelEvent(HOLD_LABELLED);
  assert.equal(wantsInstancesHold({ PREVIEW_INSTANCES_HOLD: "0", GITHUB_EVENT_PATH: labelled }), false);
  assert.equal(wantsInstancesHold({ PREVIEW_INSTANCES_HOLD: "", GITHUB_EVENT_PATH: labelled }), false);
  assert.equal(wantsInstancesHold({ PREVIEW_INSTANCES_HOLD: "1" }), true);
});

test("the held instances' label does not add the stale connector", () => {
  assert.equal(wantsFixture("wants_stale_mcp", { GITHUB_EVENT_PATH: writeLabelEvent(HOLD_LABELLED) }), false);
});
