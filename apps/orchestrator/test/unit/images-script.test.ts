import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { repoRoot } from "../../src/lib/paths.js";
import { tempDir } from "../helpers/env.js";

const ROOT = repoRoot(import.meta.url);

/** The OpenSandbox image a checkout's `scripts/images.sh` builds. */
function opensandboxImage(checkout: string): string {
  const result = spawnSync("bash", [path.join(checkout, "scripts/images.sh"), "opensandbox-image"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("the stack runs the OpenSandbox image scripts/images.sh builds", () => {
  const compose = readFileSync(path.join(ROOT, "docker-compose.yml"), "utf8");
  const [, image] = /^ {2}opensandbox:\n {4}image: (\S+)$/m.exec(compose) ?? [];
  assert.equal(image, opensandboxImage(ROOT));
});

test("the OpenSandbox image's tag changes with its patch", () => {
  const checkout = tempDir("guilds-images-");
  mkdirSync(path.join(checkout, "scripts"));
  for (const name of ["images.sh", "opensandbox-server.patch"]) {
    copyFileSync(path.join(ROOT, "scripts", name), path.join(checkout, "scripts", name));
  }
  assert.equal(opensandboxImage(checkout), opensandboxImage(ROOT));
  appendFileSync(path.join(checkout, "scripts/opensandbox-server.patch"), "\n");
  assert.notEqual(opensandboxImage(checkout), opensandboxImage(ROOT));
});
