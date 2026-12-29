import assert from "node:assert/strict";
import { test } from "node:test";
import { daemonToken } from "../../src/sandbox/daemon-token.js";
import { machineMetadata, RunSandboxes, type MachineSpec } from "../../src/sandbox/index.js";
import {
  listSandboxes,
  wrapOpenSandbox,
  type SandboxFilter,
  type SandboxInfo,
  type SandboxManagerHandle,
} from "../../src/sandbox/sdk.js";
import { tempDir } from "../helpers/env.js";

const IMAGE = "agent-runtime:0.4";
const API_KEY = "test";
const MACHINE: MachineSpec = { id: "mach_1", orgId: "org_1", box: "standard", cpu: 1, memoryMib: 2048 };

/** `count` sandboxes labelled `metadata`, the newest first, as the server lists them: `<prefix>_<count>` to `<prefix>_1`. */
function newestFirst(prefix: string, count: number, metadata: SandboxInfo["metadata"] = {}): SandboxInfo[] {
  return Array.from({ length: count }, (_, index) => {
    const number = count - index;
    return { id: `${prefix}_${number}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, number)), metadata };
  });
}

/** The page of `running` a filter asks for, as the server answers: those with its labels, 20 to a page by default. */
function pageOf(running: SandboxInfo[], filter: SandboxFilter) {
  const labels = Object.entries(filter.metadata ?? {});
  const matching = running.filter((info) => labels.every(([name, value]) => info.metadata?.[name] === value));
  const page = filter.page ?? 1;
  const pageSize = filter.pageSize ?? 20;
  const totalPages = Math.ceil(matching.length / pageSize);
  return {
    items: matching.slice((page - 1) * pageSize, page * pageSize),
    pagination: { page, pageSize, totalItems: matching.length, totalPages, hasNextPage: page < totalPages },
  };
}

/** The sandboxes of a server that runs `running`, and the ids killed and connected to there, in order. */
async function serverRunning(running: SandboxInfo[]) {
  const killed: string[] = [];
  const connected: string[] = [];
  const sdk = wrapOpenSandbox({
    SandboxManager: {
      create: () => ({
        listSandboxInfos: async (filter: SandboxFilter) => pageOf(running, filter),
        killSandbox: async (id: string) => {
          killed.push(id);
        },
      }),
    },
    Sandbox: {
      create: async () => {
        throw new Error("no container is created");
      },
      connect: async ({ sandboxId }) => {
        connected.push(sandboxId);
        return { id: sandboxId, commands: { run: async () => ({ exitCode: 0 }) } };
      },
    },
  });
  const sandboxes = new RunSandboxes(
    { url: "http://opensandbox:8080", apiKey: API_KEY, image: IMAGE, workspaceRoot: tempDir("guilds-listing-") },
    { sdk },
  );
  await sandboxes.start();
  return { sandboxes, killed, connected };
}

const ONE_MACHINE = newestFirst("sbx", 250, machineMetadata(MACHINE, { image: IMAGE, token: daemonToken(API_KEY, MACHINE.id) }));

test("ensure keeps a machine's oldest container and kills every other, on whichever page each is", async () => {
  const { sandboxes, killed } = await serverRunning(ONE_MACHINE);
  assert.equal((await sandboxes.ensure(MACHINE)).id, "sbx_1");
  assert.equal(new Set(killed).size, 249);
  assert.equal(killed.includes("sbx_1"), false);
});

test("connectRunning connects to a machine's oldest container on the last page", async () => {
  const { sandboxes, connected } = await serverRunning(ONE_MACHINE);
  await sandboxes.connectRunning(MACHINE.id);
  assert.deepEqual(connected, ["sbx_1"]);
});

test("destroy kills a machine's containers on every page", async () => {
  const { sandboxes, killed } = await serverRunning(ONE_MACHINE);
  await sandboxes.destroy(MACHINE.id);
  assert.equal(new Set(killed).size, 250);
});

test("listRunningMachineIds names the machines of every page", async () => {
  const running = newestFirst("sbx", 250).map((info) => ({ ...info, metadata: { machine_id: `mach_of_${info.id}` } }));
  const { sandboxes } = await serverRunning(running);
  assert.equal((await sandboxes.listRunningMachineIds()).size, 250);
});

test("destroyAgentSandboxes kills the agent sandboxes that follow a full page of machines", async () => {
  const running = [...newestFirst("machine", 100, { machine_id: "mach_1" }), ...newestFirst("agent", 2, { agent_id: "a_1" })];
  const { sandboxes, killed } = await serverRunning(running);
  assert.equal(await sandboxes.destroyAgentSandboxes(), 2);
  assert.deepEqual(killed, ["agent_2", "agent_1"]);
});

test("listSandboxes lists a sandbox once when one created between two pages moves it to the next", async () => {
  let running = newestFirst("sbx", 150);
  const manager: SandboxManagerHandle = {
    listSandboxInfos: async (filter) => {
      const listed = pageOf(running, filter);
      running = [{ id: `new_${filter.page}` }, ...running];
      return listed;
    },
  };
  const ids = (await listSandboxes(manager, {})).map((info) => info.id);
  assert.deepEqual(ids, newestFirst("sbx", 150).map((info) => info.id));
});

test("listSandboxes reads a pagination spelled in snake case, and takes an answer without one as the only page", async () => {
  const pages = [{ items: [{ id: "sbx_2" }], pagination: { has_next_page: true } }, { items: [{ id: "sbx_1" }] }];
  const asked: Array<number | undefined> = [];
  const manager: SandboxManagerHandle = {
    list_sandbox_infos: async (filter) => {
      asked.push(filter.page);
      return pages[(filter.page ?? 1) - 1] ?? { items: [] };
    },
  };
  assert.deepEqual((await listSandboxes(manager, {})).map((info) => info.id), ["sbx_2", "sbx_1"]);
  assert.deepEqual(asked, [1, 2]);
});
