import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { requestHeaders } from "../../src/sandbox/index.js";
import { connectionExpecting, killSandbox, type ExpectedLabels, type SandboxPool } from "../../src/sandbox/sdk.js";
import { poolCgroup, removePool } from "../helpers/contract-runtimes.js";
import { EXECD_IMAGE, gated, IMAGES_SCRIPT, run, runOnDockerHost, startOpenSandboxServer, stdoutOf } from "../helpers/opensandbox-server.js";

test("run sandbox lifecycle against the pinned OpenSandbox server", { skip: gated }, async () => {
  const server = await startOpenSandboxServer();
  const { config, sdk, manager, workspaceRoot } = server;
  const sandboxIds = new Set<string>();
  let sessionId: string | undefined;
  try {
    const runId = "r_contract";
    const workspace = path.join(workspaceRoot, runId);
    mkdirSync(workspace);
    writeFileSync(path.join(workspace, "host-marker.txt"), "from-host\n");

    let sandbox = await sdk.Sandbox.create("python:3.12-slim", {
      timeout: null,
      timeoutSeconds: null,
      metadata: { run_id: runId },
      resource: { cpu: "1", memory: "512Mi" },
      volumes: [
        {
          name: "workspace",
          host: { path: workspace },
          mount_path: "/home/agent",
          read_only: false,
        },
      ],
      connection_config: config,
    });
    sandboxIds.add(sandbox.id);

    const info = await manager.getSandboxInfo!(sandbox.id);
    assert.equal(info.expires_at ?? null, null);

    const matches = await manager.listSandboxInfos!({
      states: ["Running"],
      metadata: { run_id: runId },
    });
    const listed = matches.sandbox_infos ?? matches.sandboxInfos ?? matches.items ?? [];
    assert.deepEqual(listed.map((item) => item.id), [sandbox.id]);

    const marker = await sandbox.commands.run("cat host-marker.txt", { workingDirectory: "/home/agent" });
    assert.equal(stdoutOf(marker).trim(), "from-host");

    const persisted = await sandbox.commands.run("printf 'from-sandbox\\n' > persisted.txt", {
      workingDirectory: "/home/agent",
    });
    assert.equal(persisted.exit_code ?? persisted.exitCode, 0);
    assert.equal(readFileSync(path.join(workspace, "persisted.txt"), "utf8"), "from-sandbox\n");

    sessionId = await sandbox.commands.createSession!("/home/agent");
    const background = await sandbox.commands.runInSession!(
      sessionId,
      "sleep 120 >/dev/null 2>&1 & echo $! > background.pid",
    );
    assert.equal(background.exit_code ?? background.exitCode, 0);

    await sandbox.close?.();
    sandbox = await sdk.Sandbox.connect(nextId(sandboxIds), { connection_config: config });

    const alive = await sandbox.commands.runInSession!(
      sessionId,
      "kill -0 $(cat background.pid) && printf 'alive\\n'",
    );
    assert.equal(stdoutOf(alive).trim(), "alive");

    const cancellable = await sandbox.commands.run("sleep 120", {
      background: true,
      workingDirectory: "/home/agent",
      on_init: (init: { id?: string }) => {
        assert.ok(init.id);
      },
    } as never);
    assert.ok(cancellable.id);
    assert.equal((await sandbox.commands.getCommandStatus!(cancellable.id)).running, true);
    await sandbox.commands.interrupt!(cancellable.id);
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const status = await sandbox.commands.getCommandStatus!(cancellable.id);
      if (status.running === false) {
        break;
      }
      await delay(100);
      if (attempt === 39) {
        throw new Error("interrupted command remained active");
      }
    }

    assert.ok(sandbox.getEndpoint);
    const endpoint = await sandbox.getEndpoint(44772);
    assert.ok(endpoint.endpoint);
    assert.equal(typeof endpoint.build_request_headers, "function");
    requestHeaders(endpoint, config);

    await sandbox.commands.deleteSession!(sessionId);
    sessionId = undefined;
    await sandbox.destroy?.();
    sandboxIds.delete(sandbox.id);

    const recreated = await sdk.Sandbox.create("python:3.12-slim", {
      timeout: null,
      metadata: { run_id: runId },
      resource: { cpu: "1", memory: "512Mi" },
      volumes: [
        {
          name: "workspace",
          host: { path: workspace },
          mount_path: "/home/agent",
          read_only: false,
        },
      ],
      connection_config: config,
    });
    sandboxIds.add(recreated.id);
    const restored = await recreated.commands.run("cat persisted.txt", { workingDirectory: "/home/agent" });
    assert.equal(stdoutOf(restored).trim(), "from-sandbox");
    assert.notEqual(recreated.id, info.id);
    await recreated.destroy?.();
    sandboxIds.delete(recreated.id);
  } finally {
    if (sessionId && sandboxIds.size) {
      try {
        const connected = await sdk.Sandbox.connect(nextId(sandboxIds), { connection_config: config });
        await connected.commands.deleteSession?.(sessionId);
      } catch {
        // best-effort
      }
    }
    for (const sandboxId of sandboxIds) {
      try {
        await manager.killSandbox?.(sandboxId);
      } catch {
        // best-effort
      }
    }
    await server.stop();
  }
});

test("the server gives a pool its limits before it creates a sandbox in it", { skip: gated }, async () => {
  const name = `contract_${process.pid}`;
  const { cgroup, systemd } = poolCgroup(name);
  const limits = () => runOnDockerHost(`cd /sys/fs/cgroup/${cgroup} && cat memory.max cpu.max pids.max`).split("\n");
  const server = await startOpenSandboxServer();
  const create = (sandboxId: string, pool: SandboxPool) =>
    server.sdk.Sandbox.create(EXECD_IMAGE, {
      timeout: null,
      entrypoint: ["sleep", "infinity"],
      resource: { cpu: "1", memory: "256Mi" },
      extensions: { sandboxId, pool },
      connection_config: server.config,
    });
  const [first, second, refused] = [`${name}_1`, `${name}_2`, `${name}_3`];
  try {
    await create(first, { name, cpu: 1.5, memoryMib: 512, maxProcesses: 200 });
    assert.deepEqual(limits(), [String(512 * 1024 * 1024), "150000 100000", "200"]);
    const parent = run("docker", ["inspect", "--format", "{{.HostConfig.CgroupParent}}", `sandbox-${first}`]).stdout.trim();
    assert.equal(parent, systemd ? cgroup : `/${cgroup}`);

    await create(second, { name, cpu: 2, memoryMib: 1024, maxProcesses: 300 });
    assert.deepEqual(limits(), [String(1024 * 1024 * 1024), "200000 100000", "300"]);

    // More processes than the kernel lets a cgroup hold.
    await assert.rejects(create(refused, { name, cpu: 2, memoryMib: 1024, maxProcesses: 9_999_999 }));
    assert.notEqual(run("docker", ["inspect", `sandbox-${refused}`], false).status, 0);
  } finally {
    run("docker", ["rm", "--force", `sandbox-${first}`, `sandbox-${second}`, `sandbox-${refused}`], false);
    await server.stop();
    removePool(name);
  }
});

/** Asks the server's own code for a pool on a Docker engine that says its host has cgroup v1. */
const POOL_ON_CGROUP_V1 = `
from types import SimpleNamespace
from fastapi import HTTPException
from opensandbox_server.services.docker.resource_pool import establish_resource_pool
engine = SimpleNamespace(info=lambda: {"CgroupVersion": "1", "CgroupDriver": "cgroupfs"})
try:
    establish_resource_pool(engine, SimpleNamespace(name="contract", limits=None))
except HTTPException as refused:
    print(refused.status_code, refused.detail["code"], refused.detail["message"])
`;

test("the server refuses a pool on a host without cgroup v2", { skip: gated }, () => {
  run(IMAGES_SCRIPT, ["opensandbox"]);
  const image = run(IMAGES_SCRIPT, ["opensandbox-image"]).stdout.trim();
  const { stdout } = run("docker", ["run", "--rm", "--network", "none", "--entrypoint", "python", image, "-c", POOL_ON_CGROUP_V1]);
  assert.match(stdout, /^500 DOCKER::RESOURCE_POOL_FAILED .*the host has cgroup v1, and a pool needs cgroup v2$/m);
});

test("a delete that names labels removes the container that carries them, and no other with its sandbox id", { skip: gated }, async () => {
  const sandboxId = `contract_labels_${process.pid}`;
  const server = await startOpenSandboxServer();
  const remove = async (labels: ExpectedLabels): Promise<void> =>
    killSandbox(await server.sdk.SandboxManager.create(connectionExpecting(server.config, labels)), sandboxId);
  const present = () => run("docker", ["inspect", `sandbox-${sandboxId}`], false).status === 0;
  try {
    await server.sdk.Sandbox.create(EXECD_IMAGE, {
      timeout: null,
      entrypoint: ["sleep", "infinity"],
      metadata: { creation: "rt_2", install_id: "install_contract" },
      resource: { cpu: "1", memory: "256Mi" },
      extensions: { sandboxId },
      connection_config: server.config,
    });
    for (const labels of [{ creation: "rt_1" }, { creation: null }, { creation: "rt_2", worker_generation: "g1" }]) {
      await assert.rejects(remove(labels), /is not the container the request names/);
      assert.equal(present(), true, JSON.stringify(labels));
    }
    await remove({ creation: "rt_2", install_id: "install_contract", worker_generation: null });
    assert.equal(present(), false);
  } finally {
    run("docker", ["rm", "--force", `sandbox-${sandboxId}`], false);
    await server.stop();
  }
});

function nextId(ids: Set<string>): string {
  const id = ids.values().next().value;
  assert.ok(id);
  return id;
}
