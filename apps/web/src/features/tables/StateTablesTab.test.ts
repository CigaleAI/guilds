import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryClient } from "@tanstack/react-query";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";
import type { Reach, ReachedTable } from "../../api/types/access";
import type { Collection } from "../../api/types/tables";

function reached(id: string, name: string, mode: ReachedTable["mode"]): ReachedTable {
  return {
    id,
    name,
    purpose: `${name} kept`,
    display_path: `org/o1/collections/${name}`,
    scope: id === "t3" ? "org" : "guild",
    guild: id === "t3" ? null : { id: "g1", name: "ops" },
    mode,
  };
}

function collection(table: ReachedTable, count: number | undefined): Collection {
  return {
    id: table.id,
    name: table.name,
    purpose: table.purpose,
    columns: [
      {
        name: "secret_column",
        type: "text",
        description: "hidden",
        required: false,
        unique: false,
      },
    ],
    display_path: table.display_path,
    scope: table.scope,
    guild: table.guild,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...(count === undefined ? {} : { count }),
  };
}

const leads = reached("t1", "leads", "write");
const drafts = reached("t2", "drafts", "read");
const shared = reached("t3", "shared", "read");
const reach: Reach = { notes: [], tables: [leads, drafts, shared] };

test("the guild's Tables tab shows each reached table as one link to it, with its scope, its record count, zero included, no count while unknown, its mode, and no columns", async () => {
  const window = new Window({ url: "http://localhost/guilds/g1/state/tables" });
  const globals = {
    window,
    self: window,
    document: window.document,
    scrollTo: window.scrollTo.bind(window),
    fetch: async () => new Response("{}", { status: 500 }),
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
    const React = await import("react");
    const { act, createElement } = React;
    // The design system's components reach React as a global outside Vite.
    Object.defineProperty(globalThis, "React", { value: React, configurable: true });
    const { createRoot } = await import("react-dom/client");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } =
      await import("@tanstack/react-router");
    const { accessKeys } = await import("../../api/queries/access");
    const { tableKeys } = await import("../../api/queries/tables");
    const { GuildTablesTab } = await import("./StateTablesTab");

    const client = new QueryClient({
      defaultOptions: { queries: { enabled: false, retry: false } },
    });
    queries = client;
    client.setQueryData(accessKeys.reach({ type: "guild", id: "g1" }), reach);
    client.setQueryData(tableKeys.databases, [collection(leads, 3), collection(drafts, 0)]);
    const rootRoute = createRootRoute();
    const guildRoute = createRoute({ getParentRoute: () => rootRoute, path: "guilds/$guildId" });
    const routeTree = rootRoute.addChildren([
      guildRoute.addChildren([
        createRoute({
          getParentRoute: () => guildRoute,
          path: "state/tables",
          component: GuildTablesTab,
        }),
      ]),
      createRoute({ getParentRoute: () => rootRoute, path: "tables/$collectionId" }),
    ]);
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/guilds/g1/state/tables"] }),
    });
    const container = document.createElement("div");
    const mounted = createRoot(container);
    root = mounted;
    await act(async () => {
      await router.load();
      mounted.render(
        createElement(QueryClientProvider, { client }, createElement(RouterProvider, { router })),
      );
    });

    const cards = [...container.querySelectorAll('a[href^="/tables/"]')];
    assert.deepEqual(
      cards.map((card) => card.getAttribute("href")),
      ["/tables/t1", "/tables/t2", "/tables/t3"],
      "one link per reached table, to the table",
    );
    const text = cards.map((card) => card.textContent ?? "");
    assert.match(text[0] ?? "", /leads.*Guild · ops · leads kept.*3 records.*Read & write/);
    assert.match(text[1] ?? "", /drafts.*0 records.*Read$/);
    assert.match(text[2] ?? "", /shared.*Organisation · shared kept/);
    assert.doesNotMatch(text[2] ?? "", /record/, "a table missing from the counts shows none");
    assert.doesNotMatch(container.textContent ?? "", /secret_column/, "no column list");
  } finally {
    if (root) {
      const mounted = root;
      const { act } = await import("react");
      await act(async () => mounted.unmount());
    }
    queries?.clear();
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    for (const [name, descriptor] of nodeGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    Reflect.deleteProperty(globalThis, "React");
    await window.happyDOM.close();
  }
});
