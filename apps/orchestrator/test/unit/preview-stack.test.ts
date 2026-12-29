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

test("the scripted coach is seeded first, then the rotating connector, the held instances and the run history, and the stale connector after every other seed", () => {
  const seeds = readStackFunction("up").match(/^.*\bseed_\w+.*$/gm)?.map((line) => line.trim()) ?? [];
  assert.deepEqual(seeds, [
    'if [[ -n "$fake_coach" ]]; then seed_fake_coach "$org"; fi',
    'if [[ -n "$fake_mcp" ]]; then seed_fake_mcp "$org" "$guild"; fi',
    'if [[ -n "$instances_hold" ]]; then seed_instances_hold "$org"; fi',
    'if [[ -n "$runs_history" ]]; then seed_runs_history "$org"; fi',
    'if [[ -n "$stale_mcp" ]]; then seed_stale_mcp; fi',
  ]);
});

/** `up` and the script's functions it calls before it removes the last preview. */
const UP_FUNCTIONS = [
  "fail",
  "wants_fake_coach",
  "use_fake_coach_model",
  "wants_fake_mcp",
  "wants_instances_hold",
  "wants_runs_history",
  "wants_stale_mcp",
  "up",
];

test("a preview with two scripted-model fixtures is refused before anything is removed, built or started", () => {
  const startUp = (env: Record<string, string>) =>
    runBash(
      `${UP_FUNCTIONS.map(readStackFunction).join("\n")}
remove_preview() { echo "the preview starts"; exit 0; }
(up) 2>&1 || true`,
      { PREVIEW_PASSWORD: "test", PREVIEW_MODEL_KEY: "test", PREVIEW_MODEL: "test/model", ...env },
    );
  const refusal =
    "preview: preview-fake-mcp and preview-runs-history each set the organisation's Local model provider: use one per preview";
  assert.equal(startUp({ GITHUB_EVENT_PATH: writeLabelEvent(["preview-fake-mcp", "preview-runs-history"]) }), refusal);
  assert.equal(startUp({ PREVIEW_FAKE_MCP: "1", PREVIEW_RUNS_HISTORY: "1" }), refusal);
  for (const label of ["preview-fake-mcp", "preview-runs-history"]) {
    const env = { GITHUB_EVENT_PATH: writeLabelEvent([label, "preview-stale-mcp"]) };
    assert.equal(startUp(env), "the preview starts");
  }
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
  assert.ok(removed.includes("network rm guilds-preview-1_fake-mcp"));
  assert.ok(removed.includes("network rm guilds-preview-1_instances-hold"));
  assert.ok(removed.includes("network rm guilds-preview-1_runs-history"));
  assert.ok(removed.includes("network rm guilds-preview-1_stale-mcp"));
});

/** Runs the script's `up` with `env` and every command it starts with stubbed; the calls of the stubs. */
function runUpUntilRemoval(env: Record<string, string>): { status: number | null; stdout: string; stderr: string; calls: string[] } {
  const calls = path.join(tempDir("guilds-preview-up-"), "calls");
  writeFileSync(calls, "");
  const stubs = ["docker", "curl", "git", "tar", "mkdir"].map((name) => `${name}() { echo ${name} >>"$CALLS"; }`);
  const script = `set -euo pipefail
${stubs.join("\n")}
${UP_FUNCTIONS.map(readStackFunction).join("\n")}
remove_preview() { echo remove_preview >>"$CALLS"; exit 0; }
up`;
  const { status, stdout, stderr } = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      CALLS: calls,
      PREVIEW_PASSWORD: "password",
      PREVIEW_MODEL_KEY: "key",
      PREVIEW_MODEL: "provider/model",
      ...env,
    },
  });
  return { status, stdout, stderr, calls: readFileSync(calls, "utf8").split("\n").filter(Boolean) };
}

/** The labels that add a scripted model, each with the variable that adds it without a label. */
const SCRIPTED_MODELS = [
  { label: "preview-fake-coach", variable: "PREVIEW_FAKE_COACH" },
  { label: "preview-fake-mcp", variable: "PREVIEW_FAKE_MCP" },
  { label: "preview-instances-hold", variable: "PREVIEW_INSTANCES_HOLD" },
  { label: "preview-runs-history", variable: "PREVIEW_RUNS_HISTORY" },
];

for (const [index, first] of SCRIPTED_MODELS.entries()) {
  for (const second of SCRIPTED_MODELS.slice(index + 1)) {
    test(`a preview with ${first.label} and ${second.label} is refused before anything starts`, () => {
      const refused = {
        status: 1,
        stdout: "",
        stderr: `preview: ${first.label} and ${second.label} each set the organisation's Local model provider: use one per preview\n`,
        calls: [],
      };
      const labels = ["preview", first.label, second.label];
      assert.deepEqual(runUpUntilRemoval({ GITHUB_EVENT_PATH: writeLabelEvent(labels) }), refused);
      assert.deepEqual(runUpUntilRemoval({ [first.variable]: "1", [second.variable]: "1" }), refused);
    });
  }
}

test("a preview with every label that adds a scripted model is refused with all of them named", () => {
  const labels = SCRIPTED_MODELS.map(({ label }) => label);
  assert.deepEqual(runUpUntilRemoval({ GITHUB_EVENT_PATH: writeLabelEvent(labels) }), {
    status: 1,
    stdout: "",
    stderr: `preview: ${labels.join(" and ")} each set the organisation's Local model provider: use one per preview\n`,
    calls: [],
  });
});

for (const { label } of SCRIPTED_MODELS) {
  test(`${label} is accepted beside the stale connector's label`, () => {
    assert.deepEqual(runUpUntilRemoval({ GITHUB_EVENT_PATH: writeLabelEvent(["preview", label, "preview-stale-mcp"]) }), {
      status: 0,
      stdout: "",
      stderr: "",
      calls: ["remove_preview"],
    });
  });
}
