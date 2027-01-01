import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryClient } from "@tanstack/react-query";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";
import type { Identity } from "../../api/identity";
import type { Org, UsageDayCounts, UsageTotals, UsageTrend } from "../../api/types/org";

const now = "2026-01-01T00:00:00.000Z";

function organisation(id: string): Org {
  return { id, name: id, slug: id, created_at: now, updated_at: now, max_file_mib: 30, tool_result_max_bytes: 65536, role: "owner" };
}

function identityIn(orgId: string): Identity {
  return {
    mode: "compat-cookie",
    user: {
      id: "u1",
      name: "ada",
      email: null,
      image: null,
      timezone: null,
      color: null,
      created_at: now,
      updated_at: now,
      issue_alert_severity: "low",
      platform_admin: false,
    },
    org: organisation(orgId),
    orgs: [],
  };
}

const totals: UsageTotals = {
  input_tokens: 987_654,
  output_tokens: 0,
  cache_read_tokens: 0,
  total_tokens: 987_654,
  cost_usd: 0,
  calls: 1,
  browser_input_tokens: 0,
  browser_output_tokens: 0,
  browser_cost_usd: 0,
  browser_calls: 0,
  updated_at: null,
};

function trendOf(inputTokens: number): UsageTrend {
  return {
    collection_started_at: "2026-12-24T10:00:00+00:00",
    days: [
      {
        date: "2026-12-23",
        in_progress: false,
        coverage: "unavailable",
        input_tokens: null,
        output_tokens: null,
        cost_usd: null,
        failed_runs: null,
        subscription_reports: null,
        unpriced_reports: null,
        partial_reports: null,
        missing_token_reports: null,
      },
      {
        date: "2026-12-24",
        in_progress: true,
        coverage: "partial",
        input_tokens: inputTokens,
        output_tokens: 1,
        cost_usd: 0,
        failed_runs: 0,
        subscription_reports: 1,
        unpriced_reports: 0,
        partial_reports: 0,
        missing_token_reports: 0,
      },
    ],
  };
}

test("a trend that fails to load leaves the totals, is retried alone, and is kept apart for each organisation", async () => {
  const window = new Window({ url: "http://localhost/" });
  const globals = {
    window,
    self: window,
    document: window.document,
    scrollTo: window.scrollTo.bind(window),
    getComputedStyle: window.getComputedStyle.bind(window),
    MutationObserver: window.MutationObserver,
    ResizeObserver: window.ResizeObserver,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    Node: window.Node,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MouseEvent: window.MouseEvent,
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
    const requests: string[] = [];
    let trendReply: () => Response | Promise<Response> = () =>
      Response.json({ detail: "no trend today" }, { status: 400 });
    globalThis.fetch = async (input) => {
      const path = new URL(String(input), "http://localhost").pathname;
      requests.push(path);
      if (path === "/api/usage/daily") return trendReply();
      if (path === "/api/usage") {
        const org = { id: "o1", name: "Org", slug: "org", studio: null, builder: null, archived: null };
        return Response.json({ organisation: { ...totals, ...org, guilds: [] } });
      }
      return Response.json({ detail: "Not found" }, { status: 404 });
    };

    // The router renders for a browser under Node only in a test environment.
    process.env.NODE_ENV = "test";
    const React = await import("react");
    const { act, createElement } = React;
    // Components are compiled here, outside Vite, with the classic JSX transform.
    Object.defineProperty(globalThis, "React", { value: React, configurable: true });
    const { createRoot } = await import("react-dom/client");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } =
      await import("@tanstack/react-router");
    const { SettingsPage } = await import("./SettingsPage");
    const { IdentityContext } = await import("../../app/identity");

    // A finite gcTime leaves a timer after the browser unmounts that keeps the test running.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    queries = client;
    let enterOrg: (orgId: string) => void = () => undefined;
    const rootRoute = createRootRoute();
    const settings = createRoute({
      getParentRoute: () => rootRoute,
      path: "/settings",
      component: function SettingsInOrg() {
        const [orgId, setOrgId] = React.useState("o1");
        enterOrg = setOrgId;
        return createElement(
          IdentityContext.Provider,
          { value: identityIn(orgId) },
          createElement(SettingsPage),
        );
      },
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([settings]),
      history: createMemoryHistory({ initialEntries: ["/settings?tab=usage"] }),
    });
    const container = document.body.appendChild(document.createElement("div"));
    const mounted = createRoot(container);
    root = mounted;
    const settle = (change: () => unknown) =>
      act(async () => {
        await change();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    const text = () => container.textContent ?? "";
    const until = async (shown: () => boolean, what: string) => {
      for (let tick = 0; tick < 40 && !shown(); tick++) await settle(() => undefined);
      assert.ok(shown(), what);
    };

    await settle(async () => {
      await router.load();
      mounted.render(
        createElement(QueryClientProvider, { client }, createElement(RouterProvider, { router })),
      );
    });
    await until(() => text().includes("no trend today"), "the trend's failure");
    const lifetime = new Intl.NumberFormat().format(987_654);
    assert.ok(text().includes(lifetime), "the lifetime totals stay");
    assert.ok(text().includes("By guild and agent"), "the guild list stays");

    trendReply = () => Response.json(trendOf(4321));
    const retry = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Retry",
    );
    assert.ok(retry, "the Retry button");
    await settle(() => retry.click());
    const counted = new Intl.NumberFormat().format(4321);
    await until(() => text().includes(counted), "the retried trend");
    assert.equal(requests.filter((path) => path === "/api/usage").length, 1, "the totals are not fetched again");

    // Each chart has a description and the same days as a table.
    const charts = [...container.querySelectorAll('[role="img"]')].map(
      (chart) => chart.getAttribute("aria-label") ?? "",
    );
    for (const title of ["Tokens", "Known spend (USD)", "Failed runs"]) {
      assert.ok(charts.some((label) => label.startsWith(`${title} per UTC day`)), title);
      const table = container.querySelector(`table[aria-label="${title}, daily values"]`);
      assert.equal(table?.querySelectorAll("tbody tr").length, 2);
      assert.match(table?.textContent ?? "", /Unavailable/);
      assert.match(table?.textContent ?? "", /Partial day, in progress/);
    }
    assert.match(text(), /no subscription price for 1 turn/);

    // Another organisation's page never shows this one's trend, not even while its own loads.
    let answer: (reply: Response) => void = () => undefined;
    trendReply = () => new Promise((resolve) => (answer = resolve));
    await settle(() => enterOrg("o2"));
    assert.equal(text().includes(counted), false);
    await settle(() => answer(Response.json(trendOf(8765))));
    await until(() => text().includes(new Intl.NumberFormat().format(8765)), "the other organisation's trend");
    assert.equal(text().includes(counted), false);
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

const idle: UsageDayCounts = {
  input_tokens: 0,
  output_tokens: 0,
  cost_usd: 0,
  failed_runs: 0,
  subscription_reports: 0,
  unpriced_reports: 0,
  partial_reports: 0,
  missing_token_reports: 0,
};

/** The peak each chart shows above its bars and the one its description names, by chart title. */
async function renderedPeaks(days: Partial<UsageDayCounts>[]) {
  const { default: React, createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { orgKeys } = await import("../../api/queries/org");
  const { IdentityContext } = await import("../../app/identity");
  const { UsageTrendCharts } = await import("./UsageTrendCharts");
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  const trend: UsageTrend = {
    collection_started_at: "2026-12-20T10:00:00+00:00",
    days: days.map((counts, index) => ({
      date: `2026-12-${24 + index}`,
      in_progress: index === days.length - 1,
      coverage: "complete",
      ...idle,
      ...counts,
    })),
  };
  client.setQueryData(orgKeys.usageTrend("o1", "u1"), trend);
  // Components are compiled here, outside Vite, with the classic JSX transform.
  Object.defineProperty(globalThis, "React", { value: React, configurable: true });
  try {
    const markup = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          IdentityContext.Provider,
          { value: identityIn("o1") },
          createElement(UsageTrendCharts),
        ),
      ),
    );
    const charts = markup.matchAll(
      /role="img" aria-label="(.+?) per UTC day, .*?Highest day: (.*?)\. [^"]*"[^>]*><span[^>]*>(.*?)<\/span>/g,
    );
    return Object.fromEntries(
      [...charts].map(([, title, described, visible]) => [title, { described, visible }]),
    );
  } finally {
    Reflect.deleteProperty(globalThis, "React");
  }
}

function peak(text: string) {
  return { described: text, visible: text };
}

test("each chart shows and describes the same peak, qualified when a day is incomplete", async () => {
  const unreportedTurn = { subscription_reports: 1, missing_token_reports: 1 };
  assert.deepEqual(await renderedPeaks([{}, unreportedTurn]), {
    Tokens: peak("tokens not reported"),
    "Known spend (USD)": peak("no known spend"),
    "Failed runs": peak("0"),
  });
  assert.deepEqual(await renderedPeaks([{ input_tokens: 1234, cost_usd: 1.23 }, unreportedTurn]), {
    Tokens: peak(`at least ${new Intl.NumberFormat().format(1234)}`),
    "Known spend (USD)": peak("at least $1.23"),
    "Failed runs": peak("0"),
  });
});

test("the charts of an idle window show and describe zeros", async () => {
  assert.deepEqual(await renderedPeaks([{}, {}]), {
    Tokens: peak("0"),
    "Known spend (USD)": peak("$0"),
    "Failed runs": peak("0"),
  });
});
