import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryClient } from "@tanstack/react-query";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";
import type { Collection, Column, DatabaseInput } from "../../api/types/tables";

const email: Column = {
  name: "email",
  type: "text",
  description: "The lead's email address",
  required: true,
  unique: true,
};

test("New table's JSON view writes the same table as the form: a text that is not a table says why and keeps the Form view off, Create table lists each problem and sends nothing, and a pasted table shows in the form and is created as written", async () => {
  const window = new Window({ url: "http://localhost/" });
  const globals = {
    window,
    self: window,
    document: window.document,
    scrollTo: window.scrollTo.bind(window),
    // The select and the dialog measure, observe, focus and dispatch their own events through these.
    getComputedStyle: window.getComputedStyle.bind(window),
    MutationObserver: window.MutationObserver,
    ResizeObserver: window.ResizeObserver,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    Node: window.Node,
    NodeFilter: window.NodeFilter,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    HTMLFormElement: window.HTMLFormElement,
    DocumentFragment: window.DocumentFragment,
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
    // The router renders for a browser under Node only in a test environment.
    process.env.NODE_ENV = "test";
    // The server: every table it was asked to create, each created as written.
    const posts: string[] = [];
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname !== "/api/collections" || init?.method !== "POST") {
        return Response.json([]);
      }
      posts.push(String(init.body));
      const body = JSON.parse(String(init.body)) as DatabaseInput;
      const created: Collection = {
        id: "c9",
        name: body.name,
        purpose: body.purpose,
        columns: body.columns,
        display_path: `org/o1/collections/${body.name}`,
        scope: "org",
        guild: null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      };
      return Response.json(created, { status: 201 });
    };

    const React = await import("react");
    const { act, createElement } = React;
    // The design system's components reach React as a global outside Vite.
    Object.defineProperty(globalThis, "React", { value: React, configurable: true });
    const { createRoot } = await import("react-dom/client");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } =
      await import("@tanstack/react-router");
    const { CreateTableDialog } = await import("./CreateTableDialog");

    // A finite gcTime leaves a timer after the dialog unmounts that keeps the test running.
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: Infinity },
        mutations: { gcTime: Infinity },
      },
    });
    queries = client;
    const rootRoute = createRootRoute();
    const routeTree = rootRoute.addChildren([
      createRoute({
        getParentRoute: () => rootRoute,
        path: "/",
        component: () =>
          createElement(CreateTableDialog, { open: true, onOpenChange: () => undefined }),
      }),
      createRoute({ getParentRoute: () => rootRoute, path: "tables/$collectionId" }),
    ]);
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    const container = document.body.appendChild(document.createElement("div"));
    const mounted = createRoot(container);
    root = mounted;
    const settle = (change: () => unknown) =>
      act(async () => {
        await change();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    const until = async (shown: () => boolean, what: string) => {
      for (let tick = 0; tick < 40 && !shown(); tick++) await settle(() => undefined);
      assert.ok(shown(), what);
    };
    const button = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (candidate) => candidate.textContent?.trim() === label,
      );
    const press = (label: string) =>
      settle(() => {
        const target = button(label);
        assert.ok(target, `the ${label} button`);
        target.click();
      });
    const jsonField = () => {
      const label = [...document.querySelectorAll("label")].find((candidate) =>
        candidate.textContent?.startsWith("Table as JSON"),
      );
      return document.querySelector<HTMLTextAreaElement>(`[id="${label?.htmlFor ?? ""}"]`);
    };
    const json = (text: string) =>
      settle(() => {
        const field = jsonField();
        assert.ok(field, "the JSON field");
        Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set?.call(
          field,
          text,
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const page = () => document.body.textContent ?? "";

    await settle(async () => {
      await router.load();
      mounted.render(
        createElement(QueryClientProvider, { client }, createElement(RouterProvider, { router })),
      );
    });
    await until(() => button("JSON") !== undefined, "the dialog");

    // The JSON view opens on the table as the form holds it: no name, no purpose, one blank column.
    await press("JSON");
    assert.deepEqual(JSON.parse(jsonField()?.value ?? ""), {
      name: "",
      purpose: "",
      columns: [{ name: "", type: "text", description: "", required: false, unique: false }],
    });

    // A text that is not a table says why under it, and the Form view is off until it is one.
    await json('{ "name": "leads", "columns": 4 }');
    assert.match(page(), /columns must be a list of columns\./);
    assert.equal(button("Form")?.disabled, true);

    // Create table on a table that cannot be created lists each problem and sends nothing.
    await json(JSON.stringify({ name: "Leads", columns: [email, { name: "id", type: "number" }] }));
    assert.equal(button("Form")?.disabled, false);
    await press("Create table");
    assert.match(page(), /Name: Lowercase letters, digits, _ and -, starting with a letter\./);
    assert.match(page(), /Purpose: say what the table tracks\./);
    assert.match(page(), /Column 2 \(id\): "id" is reserved\./);
    assert.equal(posts.length, 0);

    // A pasted table shows in the form, and comes back as JSON unchanged.
    const table = { name: "leads", purpose: "People to contact", columns: [email] };
    await json(JSON.stringify(table));
    await press("Form");
    assert.equal(
      document.querySelector<HTMLInputElement>('input[placeholder="degen-projects"]')?.value,
      "leads",
    );
    await press("JSON");
    assert.deepEqual(JSON.parse(jsonField()?.value ?? ""), table);

    // It is created as written, for the organisation, and the page moves to it.
    await press("Create table");
    await until(() => posts.length === 1, "the table sent");
    assert.deepEqual(JSON.parse(posts[0] ?? ""), { ...table, guild_id: null });
    await until(() => router.state.location.pathname === "/tables/c9", "the new table opened");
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
