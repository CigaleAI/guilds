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
  writeFileSync(
    file,
    JSON.stringify({ pull_request: { labels: labels.map((name) => ({ name })) } }),
  );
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

/** Whether a preview started with `env` seeds the routines upgrade. */
function wantsRoutinesUpgrade(env: Record<string, string>): boolean {
  return wantsFixture("wants_routines_upgrade", env);
}

/** Whether a preview started with `env` carries the routines chat. */
function wantsRoutinesChat(env: Record<string, string>): boolean {
  return wantsFixture("wants_routines_chat", env);
}

const LABELLED = ["preview", "preview-routines-upgrade"];

test("a preview seeds the routines upgrade when its pull request carries the label", () => {
  assert.equal(wantsRoutinesUpgrade({ GITHUB_EVENT_PATH: writeLabelEvent(LABELLED) }), true);
});

test("a preview without the label, or without a workflow event, does not seed the routines upgrade", () => {
  assert.equal(wantsRoutinesUpgrade({ GITHUB_EVENT_PATH: writeLabelEvent(["preview"]) }), false);
  assert.equal(wantsRoutinesUpgrade({ GITHUB_EVENT_PATH: writeLabelEvent([]) }), false);
  assert.equal(wantsRoutinesUpgrade({}), false);
});

test("PREVIEW_ROUTINES_UPGRADE decides over the label", () => {
  const labelled = writeLabelEvent(LABELLED);
  assert.equal(
    wantsRoutinesUpgrade({ PREVIEW_ROUTINES_UPGRADE: "0", GITHUB_EVENT_PATH: labelled }),
    false,
  );
  assert.equal(
    wantsRoutinesUpgrade({ PREVIEW_ROUTINES_UPGRADE: "", GITHUB_EVENT_PATH: labelled }),
    false,
  );
  assert.equal(wantsRoutinesUpgrade({ PREVIEW_ROUTINES_UPGRADE: "1" }), true);
});

const CHAT_LABELLED = ["preview", "preview-routines-chat"];

test("a preview carries the routines chat when its pull request carries the label", () => {
  assert.equal(wantsRoutinesChat({ GITHUB_EVENT_PATH: writeLabelEvent(CHAT_LABELLED) }), true);
});

test("a preview without the label, or without a workflow event, leaves the routines chat out", () => {
  assert.equal(wantsRoutinesChat({ GITHUB_EVENT_PATH: writeLabelEvent(LABELLED) }), false);
  assert.equal(wantsRoutinesChat({ GITHUB_EVENT_PATH: writeLabelEvent([]) }), false);
  assert.equal(wantsRoutinesChat({ GITHUB_EVENT_PATH: "/nonexistent/event.json" }), false);
  assert.equal(wantsRoutinesChat({}), false);
});

test("PREVIEW_ROUTINES_CHAT decides over the label", () => {
  const labelled = writeLabelEvent(CHAT_LABELLED);
  assert.equal(wantsRoutinesChat({ PREVIEW_ROUTINES_CHAT: "0", GITHUB_EVENT_PATH: labelled }), false);
  assert.equal(wantsRoutinesChat({ PREVIEW_ROUTINES_CHAT: "", GITHUB_EVENT_PATH: labelled }), false);
  assert.equal(wantsRoutinesChat({ PREVIEW_ROUTINES_CHAT: "1" }), true);
});

test("the routines chat label does not seed the routines upgrade", () => {
  assert.equal(wantsRoutinesUpgrade({ GITHUB_EVENT_PATH: writeLabelEvent(CHAT_LABELLED) }), false);
});
