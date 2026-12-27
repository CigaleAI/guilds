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

/** What a bash script that ends well prints. */
function runBash(script: string, env: Record<string, string> = {}): string {
  const { status, stdout, stderr } = spawnSync("bash", ["-c", `set -euo pipefail\n${script}`], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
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

/** Whether a preview started with `env` carries the run history. */
function wantsRunsHistory(env: Record<string, string>): boolean {
  return wantsFixture("wants_runs_history", env);
}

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

test("the run history is seeded when the preview carries it, and the stale connector after every other seed", () => {
  const seeds = readStackFunction("up").match(/^.*\bseed_\w+.*$/gm)?.map((line) => line.trim()) ?? [];
  assert.ok(seeds.includes('if [[ -n "$runs_history" ]]; then seed_runs_history "$org"; fi'), seeds.join("\n"));
  assert.equal(seeds.at(-1), 'if [[ -n "$stale_mcp" ]]; then seed_stale_mcp; fi');
});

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
  assert.ok(removed.includes("network rm guilds-preview-1_fake-coach"));
  assert.ok(removed.includes("network rm guilds-preview-1_runs-history"));
  assert.ok(removed.includes("network rm guilds-preview-1_stale-mcp"));
});

/** Runs the script's `up` with `env` as far as its first change to the machine, which prints `started`. */
function startPreview(env: Record<string, string>) {
  const functions = ["fail", "wants_fake_coach", "use_fake_coach_model", "wants_runs_history", "wants_stale_mcp", "up"];
  const script = `set -euo pipefail
${functions.map(readStackFunction).join("\n")}
remove_preview() { echo started; exit 0; }
up`;
  const { status, stdout, stderr } = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      PREVIEW_PASSWORD: "password",
      PREVIEW_MODEL_KEY: "key",
      PREVIEW_MODEL: "openrouter/model",
      ...env,
    },
  });
  return { status, stdout: stdout.trim(), stderr: stderr.trim() };
}

test("a preview with both the scripted coach and the run history is refused before anything starts", () => {
  const refused = {
    status: 1,
    stdout: "",
    stderr:
      "preview: preview-fake-coach and preview-runs-history each set the organisation's Local model provider: use one per preview",
  };
  const labels = ["preview", "preview-fake-coach", "preview-runs-history"];
  assert.deepEqual(startPreview({ GITHUB_EVENT_PATH: writeLabelEvent(labels) }), refused);
  assert.deepEqual(startPreview({ PREVIEW_FAKE_COACH: "1", PREVIEW_RUNS_HISTORY: "1" }), refused);
});

test("the scripted coach and the run history each start alongside the stale connector", () => {
  const started = { status: 0, stdout: "started", stderr: "" };
  for (const label of ["preview-fake-coach", "preview-runs-history"]) {
    const labels = ["preview", label, "preview-stale-mcp"];
    assert.deepEqual(startPreview({ GITHUB_EVENT_PATH: writeLabelEvent(labels) }), started, label);
  }
});
