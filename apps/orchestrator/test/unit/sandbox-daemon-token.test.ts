import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import fastifyWebsocket from "@fastify/websocket";
import Fastify from "fastify";
import WebSocket from "ws";
import { proxyHttp, startSandboxWsProxy } from "../../src/http/sandbox-proxy.js";
import { asAgentId, primaryInstanceId } from "../../src/lib/instance-ids.js";
import { daemonToken, daemonTokenFingerprint } from "../../src/sandbox/daemon-token.js";
import { RunSandboxes, type AgentSeat, type MachineSpec } from "../../src/sandbox/index.js";
import { exitCodeOf, stdoutOf } from "../../src/sandbox/sdk.js";
import { tempDir } from "../helpers/env.js";
import { startTokenDaemonServer, type TokenDaemonServer } from "../helpers/token-daemon.js";

const MACHINE: MachineSpec = { id: "mach_1", orgId: "org_1", box: "standard", cpu: 1, memoryMib: 2048 };
const SEAT: AgentSeat = { agentId: asAgentId("a_1"), instanceId: primaryInstanceId("a_1"), machineId: "mach_1", slot: 0, browserLanguage: "en-US" };
const API_KEY = "server-key";

let server: TokenDaemonServer;
const workspaceRoot = tempDir("guilds-daemon-token-");

before(async () => {
  server = await startTokenDaemonServer();
});

beforeEach(() => {
  server.containers.length = 0;
  server.served.length = 0;
});

after(() => server.stop());

/** A started manager on the fake server, holding nothing of an earlier one: an orchestrator after a restart. */
async function startedManager(apiKey = API_KEY): Promise<RunSandboxes> {
  const sandboxes = new RunSandboxes({ url: server.url, apiKey, image: "agent-runtime:0.4", workspaceRoot });
  await sandboxes.start();
  return sandboxes;
}

test("a daemon token is stable for a machine and differs by machine and by key", () => {
  const token = daemonToken(API_KEY, "mach_1");
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(daemonToken(API_KEY, "mach_1"), token);
  assert.notEqual(daemonToken(API_KEY, "mach_2"), token);
  assert.notEqual(daemonToken("other-key", "mach_1"), token);
});

test("a token's fingerprint is a label value that does not hold the token", () => {
  const token = daemonToken(API_KEY, "mach_1");
  assert.match(daemonTokenFingerprint(token), /^[0-9a-f]{16}$/);
  assert.equal(token.includes(daemonTokenFingerprint(token)), false);
});

test("a container is created with its machine's token, and its labels hold only the fingerprint", async () => {
  await (await startedManager()).ensure(MACHINE);
  const token = daemonToken(API_KEY, MACHINE.id);
  assert.deepEqual(server.containers[0]?.env, { EXECD_ACCESS_TOKEN: token });
  assert.equal(server.containers[0]?.metadata.daemon_token, daemonTokenFingerprint(token));
  assert.equal(Object.values(server.containers[0]?.metadata ?? {}).includes(token), false);
});

test("commands and file calls carry the token on a new container and on one found after a restart", async () => {
  const created = await (await startedManager()).ensure(MACHINE);
  const restarted = await startedManager();
  const kept = await restarted.ensure(MACHINE);
  const running = await restarted.connectRunning(MACHINE.id);
  assert.ok(running);
  assert.equal(server.containers.length, 1);
  for (const sandbox of [created, kept, running]) {
    server.served.length = 0;
    const result = await sandbox.commands.run("true");
    assert.equal(exitCodeOf(result), 0);
    assert.equal(stdoutOf(result), "ran");
    await sandbox.files?.moveFiles([{ src: "/a", dest: "/b" }]);
    assert.deepEqual(server.served, ["POST 44772/command", "POST 44772/files/mv"]);
  }
});

test("a container whose daemon requires no token, or another key's, is replaced at the next ensure", async () => {
  await (await startedManager()).ensure(MACHINE);
  const container = server.containers[0];
  assert.ok(container);
  delete container.metadata.daemon_token;
  container.env = {};
  await (await startedManager()).ensure(MACHINE);
  assert.equal(server.containers.length, 1);
  assert.equal(server.containers[0]?.env.EXECD_ACCESS_TOKEN, daemonToken(API_KEY, MACHINE.id));
  await (await startedManager("rotated-key")).ensure(MACHINE);
  assert.equal(server.containers.length, 1);
  assert.equal(server.containers[0]?.env.EXECD_ACCESS_TOKEN, daemonToken("rotated-key", MACHINE.id));
});

test("the browser and terminal views reach their ports with the token, over HTTP and WebSocket", async () => {
  const sandboxes = await startedManager();
  const sandbox = await sandboxes.ensure(MACHINE);
  const targets = {
    novnc: await sandboxes.novncTarget(sandbox, SEAT),
    cdp: await sandboxes.cdpTarget(sandbox, SEAT),
    cli: await sandboxes.cliTarget(sandbox, SEAT, "secret"),
  };
  const app = Fastify();
  await app.register(fastifyWebsocket);
  for (const [name, [base, extraHeaders]] of Object.entries(targets)) {
    app.get(`/${name}`, async (request, reply) => proxyHttp(request, reply, base, extraHeaders, "page"));
    app.get(`/${name}/ws`, { websocket: true }, (socket, request) =>
      startSandboxWsProxy(socket, request, async () => ({ base, extraHeaders, pathPart: "ws" }), () => undefined));
  }
  await app.listen({ port: 0, host: "127.0.0.1" });
  try {
    for (const name of Object.keys(targets)) {
      assert.equal((await app.inject({ method: "GET", url: `/${name}` })).statusCode, 200, name);
      const socket = new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/${name}/ws`);
      const [frame] = await once(socket, "message");
      assert.equal(String(frame), "terminal", name);
      socket.close();
    }
    assert.equal((await fetch(`${targets.novnc[0]}/page`)).status, 401, "without the token");
  } finally {
    await app.close();
  }
});
