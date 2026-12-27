import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { repoRoot } from "../../src/lib/paths.js";
import { tempDir } from "../helpers/env.js";

/** The function `name` as scripts/preview-stack.sh defines it; the script itself starts a preview. */
function readStackFunction(name: string): string {
  const script = readFileSync(path.join(repoRoot(import.meta.url), "scripts/preview-stack.sh"), "utf8");
  const found = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m").exec(script);
  assert.ok(found, `scripts/preview-stack.sh defines ${name}`);
  return found[0];
}

/** How a bash script ends, and what it prints. */
function spawnBash(script: string, env: Record<string, string>) {
  return spawnSync("bash", ["-c", `set -euo pipefail\n${script}`], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
}

/** What a bash script that ends well prints. */
function runBash(script: string, env: Record<string, string> = {}): string {
  const { status, stdout, stderr } = spawnBash(script, env);
  assert.equal(status, 0, stderr);
  assert.equal(stderr, "");
  return stdout.trim();
}

/** The path of a workflow event of a pull request with these labels. */
function writeLabelEvent(labels: string[]): string {
  const file = path.join(tempDir("guilds-preview-event-"), "event.json");
  writeFileSync(file, JSON.stringify({ pull_request: { labels: labels.map((name) => ({ name })) } }));
  return file;
}

/** Whether the script's function `name` holds for a preview started with `env`. */
function wantsFixture(name: string, env: Record<string, string>): boolean {
  return runBash(`${readStackFunction(name)}\nif ${name}; then echo yes; else echo no; fi`, env) === "yes";
}

/** Whether a preview started with `env` seeds the routines upgrade. */
function wantsRoutinesUpgrade(env: Record<string, string>): boolean {
  return wantsFixture("wants_routines_upgrade", env);
}

/** Whether a preview started with `env` carries the routines chat. */
function wantsRoutinesChat(env: Record<string, string>): boolean {
  return wantsFixture("wants_routines_chat", env);
}

/** Whether a preview started with `env` carries the held instances. */
function wantsInstancesHold(env: Record<string, string>): boolean {
  return wantsFixture("wants_instances_hold", env);
}

/** Whether a preview started with `env` carries the run history. */
function wantsRunsHistory(env: Record<string, string>): boolean {
  return wantsFixture("wants_runs_history", env);
}

/**
 * Runs the script's `up` for a pull request with these labels, up to its first step that changes
 * the machine: each such command prints its name and ends the script.
 */
function startLabelledPreview(labels: string[]) {
  const stubs = ["remove_preview", "docker", "git", "tar", "mkdir", "curl"].map(
    (name) => `${name}() { echo "reached ${name}"; exit 0; }`,
  );
  const functions = [
    "fail",
    "wants_routines_upgrade",
    "wants_routines_chat",
    "wants_instances_hold",
    "wants_runs_history",
    "wants_stale_mcp",
    "up",
  ].map(readStackFunction);
  return spawnBash([...functions, ...stubs, "up"].join("\n"), {
    PREVIEW_PASSWORD: "test-password",
    PREVIEW_MODEL_KEY: "test-key",
    PREVIEW_MODEL: "test/model",
    GITHUB_EVENT_PATH: writeLabelEvent(["preview", ...labels]),
  });
}

const UPGRADE_LABELLED = ["preview", "preview-routines-upgrade"];

test("a preview seeds the routines upgrade when its pull request carries the label", () => {
  assert.equal(wantsRoutinesUpgrade({ GITHUB_EVENT_PATH: writeLabelEvent(UPGRADE_LABELLED) }), true);
});

test("a preview without the label, or without a workflow event, does not seed the routines upgrade", () => {
  assert.equal(wantsRoutinesUpgrade({ GITHUB_EVENT_PATH: writeLabelEvent(["preview"]) }), false);
  assert.equal(wantsRoutinesUpgrade({ GITHUB_EVENT_PATH: writeLabelEvent([]) }), false);
  assert.equal(wantsRoutinesUpgrade({}), false);
});

test("PREVIEW_ROUTINES_UPGRADE decides over the label", () => {
  const labelled = writeLabelEvent(UPGRADE_LABELLED);
  assert.equal(wantsRoutinesUpgrade({ PREVIEW_ROUTINES_UPGRADE: "0", GITHUB_EVENT_PATH: labelled }), false);
  assert.equal(wantsRoutinesUpgrade({ PREVIEW_ROUTINES_UPGRADE: "", GITHUB_EVENT_PATH: labelled }), false);
  assert.equal(wantsRoutinesUpgrade({ PREVIEW_ROUTINES_UPGRADE: "1" }), true);
});

const CHAT_LABELLED = ["preview", "preview-routines-chat"];

test("a preview carries the routines chat when its pull request carries the label", () => {
  assert.equal(wantsRoutinesChat({ GITHUB_EVENT_PATH: writeLabelEvent(CHAT_LABELLED) }), true);
});

test("a preview without the label, or without a workflow event, leaves the routines chat out", () => {
  assert.equal(wantsRoutinesChat({ GITHUB_EVENT_PATH: writeLabelEvent(UPGRADE_LABELLED) }), false);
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

const HISTORY_LABELLED = ["preview", "preview-runs-history"];

test("a preview carries the run history when its pull request carries the label", () => {
  assert.equal(wantsRunsHistory({ GITHUB_EVENT_PATH: writeLabelEvent(HISTORY_LABELLED) }), true);
});

test("a preview without the label, or without a workflow event, leaves the run history out", () => {
  assert.equal(wantsRunsHistory({ GITHUB_EVENT_PATH: writeLabelEvent(["preview", "preview-stale-mcp"]) }), false);
  assert.equal(wantsRunsHistory({ GITHUB_EVENT_PATH: writeLabelEvent([]) }), false);
  assert.equal(wantsRunsHistory({ GITHUB_EVENT_PATH: "/nonexistent/event.json" }), false);
  assert.equal(wantsRunsHistory({}), false);
});

test("PREVIEW_RUNS_HISTORY decides over the label", () => {
  const labelled = writeLabelEvent(HISTORY_LABELLED);
  assert.equal(wantsRunsHistory({ PREVIEW_RUNS_HISTORY: "0", GITHUB_EVENT_PATH: labelled }), false);
  assert.equal(wantsRunsHistory({ PREVIEW_RUNS_HISTORY: "", GITHUB_EVENT_PATH: labelled }), false);
  assert.equal(wantsRunsHistory({ PREVIEW_RUNS_HISTORY: "1" }), true);
});

test("the run history's label does not add the stale connector", () => {
  assert.equal(wantsFixture("wants_stale_mcp", { GITHUB_EVENT_PATH: writeLabelEvent(HISTORY_LABELLED) }), false);
});

test("the run history adds its Compose file and its container's log", () => {
  const printed = runBash(
    `compose=(docker compose); logged=(orchestrator)
${readStackFunction("add_runs_history")}
add_runs_history
echo "\${compose[*]} | \${logged[*]}"`,
  );
  assert.equal(printed, "docker compose -f docker-compose.preview-runs-history.yml | orchestrator runs-history");
  assert.ok(existsSync(path.join(repoRoot(import.meta.url), "docker-compose.preview-runs-history.yml")));
});

test("the held instances are seeded after the routines and before the run history, and the stale connector after every other seed", () => {
  const seeds = readStackFunction("up").match(/^.*\bseed_\w+.*$/gm)?.map((line) => line.trim()) ?? [];
  assert.deepEqual(seeds, [
    'seed_routines_upgrade "$org"',
    'if [[ -n "$routines_chat" ]]; then seed_routines_chat "$org"; fi',
    'if [[ -n "$instances_hold" ]]; then seed_instances_hold "$org"; fi',
    'if [[ -n "$runs_history" ]]; then seed_runs_history "$org"; fi',
    'if [[ -n "$stale_mcp" ]]; then seed_stale_mcp; fi',
  ]);
});

/** The labels that each set the organisation's Local model provider, in the order a refusal names them. */
const SCRIPTED_LABELS = ["preview-routines-chat", "preview-instances-hold", "preview-runs-history"];

for (const [index, first] of SCRIPTED_LABELS.entries()) {
  for (const second of SCRIPTED_LABELS.slice(index + 1)) {
    test(`a preview with ${first} and ${second} is refused before anything starts`, () => {
      const { status, stdout, stderr } = startLabelledPreview([second, first]);
      assert.equal(status, 1);
      assert.equal(stdout, "");
      assert.equal(
        stderr,
        `preview: ${first} ${second}: each sets the organisation's Local model provider, use one per preview\n`,
      );
    });
  }
}

for (const label of SCRIPTED_LABELS) {
  test(`a preview with ${label} and preview-stale-mcp is accepted`, () => {
    const { status, stdout, stderr } = startLabelledPreview([label, "preview-stale-mcp"]);
    assert.equal(status, 0, stderr);
    assert.equal(stdout, "reached remove_preview\n");
    assert.equal(stderr, "");
  });
}

test("removing a preview removes the networks of its optional Compose files", () => {
  const folder = tempDir("guilds-preview-remove-");
  const calls = path.join(folder, "docker-calls");
  runBash(
    `docker() { echo "$*" >>"$DOCKER_CALLS"; }
project=guilds-preview-1; state="$FOLDER/state"; tree="$state/tree"; hash_file=hash
${readStackFunction("remove_preview")}
remove_preview`,
    { DOCKER_CALLS: calls, FOLDER: folder, ORCHESTRATOR_IMAGE: "guilds-preview-1:local" },
  );
  const removed = readFileSync(calls, "utf8").split("\n");
  assert.ok(removed.includes("network rm guilds-preview-1_routines-chat"));
  assert.ok(removed.includes("network rm guilds-preview-1_instances-hold"));
  assert.ok(removed.includes("network rm guilds-preview-1_runs-history"));
  assert.ok(removed.includes("network rm guilds-preview-1_stale-mcp"));
});
