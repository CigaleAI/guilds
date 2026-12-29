import assert from "node:assert/strict";
import { test } from "node:test";
import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import {
  listSandboxes,
  type SandboxFilter,
  type SandboxInfo,
  type SandboxManagerHandle,
} from "../../src/sandbox/sdk.js";
import { SandboxEngine } from "../helpers/sandbox-engine.js";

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

test("stopping an instance removes every container that names it, on whichever page each is", async () => {
  const engine = new SandboxEngine();
  engine.containers = Array.from({ length: 250 }, (_, index) => ({
    id: `sbx_${index}`, state: "Running", metadata: { instance_id: "a_1", machine_id: "mach_1" },
  }));
  await (await engine.provider()).destroy({ instanceId: primaryInstanceId("a_1"), machineId: "mach_1" });
  assert.deepEqual(engine.containers, []);
});

test("the containers of every page are listed", async () => {
  const engine = new SandboxEngine();
  engine.containers = Array.from({ length: 250 }, (_, index) => ({
    id: `i_${index}`, state: "Running", metadata: { instance_id: `i_${index}`, machine_id: "mach_1" },
  }));
  assert.equal((await (await engine.provider()).listContainers()).containers.length, 250);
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
