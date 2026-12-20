import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryClient } from "@tanstack/react-query";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";
import type { Collection, CollectionRecord, Column } from "../../api/types/tables";

function column(name: string, type: Column["type"], extra: Partial<Column> = {}): Column {
  return { name, type, description: "", required: false, unique: false, ...extra };
}

const collection: Collection = {
  id: "c1",
  name: "Leads",
  purpose: "",
  columns: [column("score", "number", { required: true }), column("notes", "text")],
  display_path: "org/o1/collections/leads",
  scope: "org",
  guild: null,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  count: 52,
};

function record(id: number): CollectionRecord {
  return {
    id,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    updated_by: null,
    version: 1,
    display_path: "",
    score: id,
    notes: `note ${id}`,
  };
}

test("a record steps to its neighbours on the page, and over a page's edge to the page beside it", async () => {
  const { recordSteps } = await import("./recordSteps");
  const records = [record(51), record(52)];
  const view = { records, offset: 50, total: 52, pageSize: 50 };
  assert.deepEqual(recordSteps(view, 51), {
    position: 51,
    total: 52,
    previous: { offset: 0, landing: "last" },
    next: { record: records[1] },
  });
  assert.deepEqual(recordSteps(view, 52), {
    position: 52,
    total: 52,
    previous: { record: records[0] },
    next: null,
  });
  assert.deepEqual(
    recordSteps({ records: [record(1)], offset: 0, total: 52, pageSize: 1 }, 1)?.next,
    { offset: 1, landing: "first" },
  );
  assert.equal(
    recordSteps({ records: [record(1)], offset: 0, total: 1, pageSize: 50 }, 1)?.previous,
    null,
  );
  assert.equal(recordSteps(view, 7), null, "a record the page does not show");
});

test("an open record steps to the ones either side, across pages, and stays put while it has an unsaved change", async () => {
  const window = new Window({ url: "http://localhost/" });
  const globals = {
    window,
    self: window,
    document: window.document,
    scrollTo: window.scrollTo.bind(window),
    // The popover and the dialog measure, observe, focus and dispatch their own events through these.
    getComputedStyle: window.getComputedStyle.bind(window),
    MutationObserver: window.MutationObserver,
    ResizeObserver: window.ResizeObserver,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    Node: window.Node,
    NodeFilter: window.NodeFilter,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    FocusEvent: window.FocusEvent,
    KeyboardEvent: window.KeyboardEvent,
    PointerEvent: window.PointerEvent,
    fetch: globalThis.fetch,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const nodeGlobals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  const nodeEnv = process.env.NODE_ENV;
  let root: Root | null = null;
  let queries: QueryClient | null = null;
  try {
    for (const [name, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    // The server: 52 records, a page of them by offset.
    const all = Array.from({ length: 52 }, (_, index) => record(index + 1));
    globalThis.fetch = async (input) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/collections/c1/records") {
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const limit = Number(url.searchParams.get("limit"));
        return Response.json({
          total: all.length,
          records: all.slice(offset, offset + limit),
          columns: collection.columns,
        });
      }
      return Response.json({ detail: "Not found" }, { status: 404 });
    };

    // The router renders for a browser under Node only in a test environment.
    process.env.NODE_ENV = "test";
    // React DOM, the query client, and the router tell browser from server when they load.
    const React = await import("react");
    const { act, createElement } = React;
    // The design system's components are compiled here, outside Vite, with the classic JSX
    // transform, so they reach React as a global.
    Object.defineProperty(globalThis, "React", { value: React, configurable: true });
    const { createRoot } = await import("react-dom/client");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { RouterProvider, createMemoryHistory, createRootRoute, createRouter } =
      await import("@tanstack/react-router");
    const { RecordsPanel } = await import("./RecordsPanel");

    // A finite gcTime leaves a timer after the panel unmounts that keeps the test running.
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: Infinity },
        mutations: { gcTime: Infinity },
      },
    });
    queries = client;
    const router = createRouter({
      routeTree: createRootRoute({ component: () => createElement(RecordsPanel, { collection }) }),
      history: createMemoryHistory(),
    });
    const container = document.body.appendChild(document.createElement("div"));
    const mounted = createRoot(container);
    root = mounted;
    const settle = (change: () => unknown) =>
      act(async () => {
        await change();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    // A fetch answers over several ticks; the view is read once it shows what it waits for.
    const until = async (shown: () => boolean, what: string) => {
      for (let tick = 0; tick < 20 && !shown(); tick++) await settle(() => undefined);
      assert.ok(shown(), what);
    };
    const button = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (candidate) =>
          candidate.getAttribute("aria-label") === label || candidate.textContent === label,
      );
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
    const shows = (text: string) => () => dialog()?.textContent?.includes(text) ?? false;
    const press = (label: string) =>
      settle(() => {
        const target = button(label);
        assert.ok(target, `the ${label} button`);
        target.click();
      });
    const notes = () => {
      const area = dialog()?.querySelector("textarea");
      assert.ok(area, "the notes field");
      return area;
    };
    const type = (text: string) =>
      settle(() => {
        const area = notes();
        Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set?.call(
          area,
          text,
        );
        area.dispatchEvent(new Event("input", { bubbles: true }));
      });

    await settle(async () => {
      await router.load();
      mounted.render(
        createElement(QueryClientProvider, { client }, createElement(RouterProvider, { router })),
      );
    });
    await until(() => container.querySelectorAll("tbody tr").length === 50, "the first page");

    // The page's first record has nothing before it.
    const rows = container.querySelectorAll<HTMLElement>("tbody tr");
    await settle(() => rows[0]?.click());
    await until(shows("Record #1"), "the first record");
    assert.ok(shows("1 of 52")());
    assert.equal(button("Previous record")?.disabled, true);
    await press("Next record");
    await until(shows("Record #2"), "the second record");
    assert.ok(shows("2 of 52")());
    assert.equal(notes().value, "note 2");
    await press("Previous record");
    await until(shows("Record #1"), "back on the first record");
    await press("Cancel");

    // An unsaved change holds the record; putting the value back frees it.
    await settle(() => rows[49]?.click());
    await until(shows("Record #50"), "the page's last record");
    await type("changed");
    assert.ok(shows("Unsaved changes")());
    assert.equal(button("Next record")?.disabled, true);
    assert.equal(button("Previous record")?.disabled, true);
    await type("note 50");
    assert.ok(shows("50 of 52")());

    // Past the page's last record comes the next page's first, and back again its last.
    await press("Next record");
    await until(shows("Record #51"), "the next page's first record");
    assert.ok(shows("51 of 52")());
    assert.equal(container.querySelectorAll("tbody tr").length, 2, "the grid follows");
    await press("Next record");
    await until(shows("Record #52"), "the last record");
    assert.equal(button("Next record")?.disabled, true);
    await press("Previous record");
    await press("Previous record");
    await until(shows("Record #50"), "the page before's last record");
    assert.ok(shows("50 of 52")());

    // A new record has no place in the view.
    await press("Cancel");
    await press("Add record");
    await until(shows("New record"), "the new record's dialog");
    assert.equal(button("Next record"), undefined);
  } finally {
    if (root) {
      const leftover: Root = root;
      const { act } = await import("react");
      await act(async () => leftover.unmount());
    }
    queries?.clear();
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    Reflect.deleteProperty(globalThis, "React");
    for (const [name, descriptor] of nodeGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    await window.happyDOM.close();
  }
});
