import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { repoRoot } from "../../src/lib/paths.js";
import { tempDir } from "../helpers/env.js";

const ROOT = repoRoot(import.meta.url);

/** `./setup.sh --env-only` on a copy of the checkout, on a Docker engine whose host has this cgroup version. */
function setUpOn(cgroupVersion: string) {
  const checkout = tempDir("guilds-setup-");
  for (const name of ["setup.sh", ".env.example"]) {
    copyFileSync(path.join(ROOT, name), path.join(checkout, name));
  }
  const bin = tempDir("guilds-setup-bin-");
  const docker = `#!/bin/sh
case "$*" in
  *CgroupVersion*) echo "${cgroupVersion}" ;;
  *OperatingSystem*) echo "Docker Desktop" ;;
  run*) cat >/dev/null ;;
esac
`;
  writeFileSync(path.join(bin, "docker"), docker, { mode: 0o755 });
  const { status, stderr } = spawnSync("bash", [path.join(checkout, "setup.sh"), "--env-only"], {
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  return { status, stderr, env: readFileSync(path.join(checkout, ".env"), "utf8") };
}

test("setup.sh prepares a host with cgroup v2, and refuses another before it generates a secret", () => {
  const prepared = setUpOn("2");
  assert.deepEqual([prepared.status, prepared.stderr], [0, ""]);
  assert.match(prepared.env, /^SECRETS_MASTER_KEY=[0-9a-f]{64}$/m);
  for (const version of ["1", ""]) {
    const refused = setUpOn(version);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /the stack needs cgroup v2: without it no agent's container starts/);
    assert.doesNotMatch(refused.env, /^SECRETS_MASTER_KEY=.+$/m);
  }
});
