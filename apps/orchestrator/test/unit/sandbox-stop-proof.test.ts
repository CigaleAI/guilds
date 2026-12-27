import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { asAgentId, primaryInstanceId } from "../../src/lib/instance-ids.js";
import { RunSandboxes, type AgentSeat } from "../../src/sandbox/index.js";
import type { SandboxHandle } from "../../src/sandbox/sdk.js";

const SEAT: AgentSeat = { agentId: asAgentId("a_1"), instanceId: primaryInstanceId("a_1"), machineId: "mach_1", slot: 2, browserLanguage: "fr-FR" };

/** A provider on a fake OpenSandbox; only the containers handed to it run commands. */
function runSandboxes(): RunSandboxes {
  return new RunSandboxes({
    url: "http://opensandbox:8080",
    apiKey: "test",
    image: "agent-runtime:0.4",
    workspaceRoot: mkdtempSync(path.join(tmpdir(), "guilds-sandbox-")),
  });
}

/** A container whose `agent-stop` exits with `exitCode` after printing `lines`, recording its timeout. */
function stopping(exitCode: number | undefined, lines: string[], timeouts: unknown[] = []): SandboxHandle {
  return {
    id: "sbx_stop",
    commands: {
      async run(_command: string, opts?: unknown) {
        timeouts.push(opts);
        const logs = { stdout: lines.map((text) => ({ text })) };
        return exitCode === undefined ? { logs } : { exit_code: exitCode, logs };
      },
    },
  };
}

test("a purge is verified only by the runtime's proof line for that instance, last", async () => {
  const sandboxes = runSandboxes();
  const timeouts: unknown[] = [];
  assert.equal(await sandboxes.purgeAgent(stopping(0, ["stopped", "verified purge a_1"], timeouts), SEAT), "verified");
  assert.deepEqual(timeouts, [{ timeoutSeconds: 75 }], "a stop may wait out the runtime's locks");
  assert.equal(await sandboxes.purgeAgent(stopping(0, []), SEAT), "unverified", "an old runtime proves nothing");
  assert.equal(await sandboxes.purgeAgent(stopping(0, ["verified purge a_2"]), SEAT), "unverified");
  assert.equal(await sandboxes.purgeAgent(stopping(0, ["verified browser a_1"]), SEAT), "unverified");
  assert.equal(await sandboxes.purgeAgent(stopping(0, ["verified purge a_1", "later"]), SEAT), "unverified");
});

test("a purge whose exit code is missing fails closed, and a browser stop needs no proof", async () => {
  const sandboxes = runSandboxes();
  await assert.rejects(() => sandboxes.purgeAgent(stopping(undefined, ["verified purge a_1"]), SEAT), /no exit code/);
  await sandboxes.stopBrowser(stopping(0, []), SEAT);
  await sandboxes.stopBrowser(stopping(0, ["verified browser a_1"]), SEAT);
});
