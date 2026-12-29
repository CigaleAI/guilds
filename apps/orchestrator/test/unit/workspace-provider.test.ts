import assert from "node:assert/strict";
import { primaryInstanceId, type InstanceId } from "../../src/lib/instance-ids.js";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { agentDisplayPath, readAgentFile, readAgentFolder, writeAgentFile } from "../../src/lib/agent-file.js";
import { MountedWorkspace, workerFiles } from "../../src/sandbox/workspace.js";
import { readSecretFile, removeSecretFile } from "../../src/secrets/agent.js";
import { tempDir } from "../helpers/env.js";
import { agentRow, FakeDB, FakeSandboxes, makeLoop } from "../helpers/generation.js";

for (const remote of [false, true]) {
  test(`workspace lifecycle on ${remote ? "a separate worker" : "local storage"}`, async () => {
    const local = tempDir("control-");
    const root = remote ? tempDir("worker-") : local;
    class Worker extends MountedWorkspace {
      constructor(private readonly id: string) {
        super(root, id, { hostId: "west", volume: "disk", generation: "1" });
      }
      override files(id: InstanceId) {
        return workerFiles(path.join(root, this.id, id), id);
      }
    }
    const sandboxes = Object.assign(new FakeSandboxes(), remote ? {
      workspace: async (id: string) => new Worker(id),
    } : {});
    const db = new FakeDB({});
    const loop = makeLoop(db, {}, local, sandboxes, { idleTimeoutMs: 20 });
    const workspace = await loop.machines.workspace("mach_1");
    await workspace.prepare(primaryInstanceId("a_1"), true);
    const files = await loop.machines.agentWorkspace(agentRow());
    const file = await writeAgentFile(files, "scripts/test.py", Buffer.from("sample"));
    assert.equal(agentDisplayPath(files, file), "/home/a_1/scripts/test.py");
    assert.equal((await readSecretFile(files, "scripts/test.py")).value, "sample");
    assert.equal((await readAgentFolder(files, "scripts", 1, 6)).files.length, 1);
    await assert.rejects(readAgentFile(files, "scripts/test.py", 5));
    await assert.rejects(writeAgentFile(files, "../outside", Buffer.from("x")));
    await loop.machines.ensureCli("a_1");
    await loop.machines.idle.get("mach_1")?.promise;
    assert.deepEqual(sandboxes.destroyed, ["mach_1"]);
    await loop.machines.wakeSandbox("a_1");
    loop.machines.cancelIdle("mach_1");
    assert.equal(sandboxes.created.length, 2);
    assert.equal((await readAgentFile(files, "scripts/test.py", 6)).bytes.toString(), "sample");
    await workspace.snapshot("first");
    await removeSecretFile(files, file);
    await assert.rejects(readAgentFile(files, "scripts/test.py", 10));
    await workspace.move(primaryInstanceId("a_1"), "mach_2");
    assert.ok(existsSync(path.join(root, "mach_2/a_1/.browser")));
    const other = await loop.machines.workspace("mach_2");
    await other.remove(primaryInstanceId("a_1"));
    await other.removeMachine();
    await workspace.removeMachine();
    assert.equal(readFileSync(path.join(root, ".snapshots/mach_1/first/a_1/scripts/test.py"), "utf8"), "sample");
    if (remote) assert.deepEqual(readdirSync(local), []);
  });
}
