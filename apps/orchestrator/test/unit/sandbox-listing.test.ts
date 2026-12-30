import assert from "node:assert/strict";
import { test } from "node:test";
import { primaryInstanceId } from "../../src/lib/instance-ids.js";
import { listSandboxes } from "../../src/sandbox/listing.js";
import type { SandboxFilter, SandboxInfo, SandboxManagerHandle } from "../../src/sandbox/sdk.js";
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

/** A manager over the newest first of `count` sandboxes, that takes the sandboxes `removals` names out once each page is made. */
function removingBetweenPages(count: number, removals: string[][]): { manager: SandboxManagerHandle; asked: number[]; left: () => string[] } {
  let running = newestFirst("sbx", count);
  const asked: number[] = [];
  const manager: SandboxManagerHandle = {
    listSandboxInfos: async (filter) => {
      const listed = pageOf(running, filter);
      const gone = removals[asked.length] ?? [];
      asked.push(filter.page ?? 1);
      running = running.filter((info) => !gone.includes(info.id));
      return listed;
    },
  };
  return { manager, asked, left: () => running.map((info) => info.id) };
}

/** The ids `sbx_<from>` down to `sbx_<to>`. */
function idsDown(from: number, to: number): string[] {
  return Array.from({ length: from - to + 1 }, (_, index) => `sbx_${from - index}`);
}

test("listSandboxes misses no sandbox when one removed between two pages moves it to a page already read", async () => {
  const cases = [
    { removals: [["sbx_350"]], asked: [1, 2, 1, 2, 3, 4] },
    { removals: [[], ["sbx_300"], ["sbx_299"]], asked: [1, 2, 3, 2, 1, 2, 3, 4] },
    { removals: [[], [], idsDown(350, 201)], asked: [1, 2, 3, 4, 2] },
    { removals: [["sbx_1"]], asked: [1, 2, 1, 2, 3, 4] },
  ];
  for (const { removals, asked } of cases) {
    const server = removingBetweenPages(350, removals);
    const ids = new Set((await listSandboxes(server.manager, {})).map((info) => info.id));
    assert.deepEqual(server.left().filter((id) => !ids.has(id)), []);
    assert.deepEqual(server.asked, asked);
  }
});

test("listSandboxes reads on to the end once sandboxes that keep going have sent it back 16 times", async () => {
  const asked: Array<number | undefined> = [];
  const manager: SandboxManagerHandle = {
    listSandboxInfos: async (filter) => {
      asked.push(filter.page);
      // One goes after each first page and one comes after each second, so the total falls on every second page.
      return filter.page === 1
        ? { items: [{ id: "sbx_2" }], pagination: { totalItems: 150, hasNextPage: true } }
        : { items: [{ id: "sbx_1" }], pagination: { totalItems: 149, hasNextPage: false } };
    },
  };
  assert.deepEqual((await listSandboxes(manager, {})).map((info) => info.id), ["sbx_2", "sbx_1"]);
  assert.equal(asked.length, 2 + 16 * 2);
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
