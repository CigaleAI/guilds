import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";
import type {
  AccessOwner,
  AgentAccess,
  McpConnection,
  McpServerAccess,
} from "../../api/types/access";
import type { Identity } from "../../api/identity";

const GUILD: AccessOwner = { scope: "guild", id: "g1" };

const identity: Identity = {
  mode: "compat-cookie",
  user: {
    id: "u1",
    name: "Ada",
    email: null,
    image: null,
    timezone: null,
    color: null,
    issue_alert_severity: "high",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    platform_admin: false,
  },
  org: {
    id: "o1",
    name: "Home",
    slug: "home",
    max_file_mib: 30, tool_result_max_bytes: 65536,
    role: "owner",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
  orgs: [],
};

/** The login the guild has to Notion, as the server reports it on the guild's access read. */
type Login = "none" | "pending" | "connected" | "needs_settings";

function notionServer(login: Login): McpServerAccess {
  return {
    id: "mcp_notion",
    slug: "notion",
    name: "Notion",
    auth: "oauth",
    auth_fields: [],
    settings_schema:
      login === "needs_settings"
        ? {
            type: "object",
            properties: { workspace: { type: "string", title: "Workspace" } },
            required: ["workspace"],
          }
        : null,
    settings: {},
    needs_settings: login === "needs_settings",
    source: "core",
    verified: true,
    experimental: false,
    publisher: "guilds",
    logo_url: null,
    description: "",
    oauth_strategy: "configured",
    oauth_setup_state: "configured",
    catalog_enabled: true,
    org_owned: false,
    enabled: true,
    source_scope: "guild",
    overlay: login === "none" ? null : { enabled: true, connection_id: "conn_notion" },
    connection_id: login === "none" ? null : "conn_notion",
    status: login === "none" ? null : login === "connected" ? "connected" : "pending",
    account_hint: login === "connected" ? "Ada's workspace" : "",
    connection_owner_scope: login === "none" ? null : "guild",
    tools: [],
  };
}

type Request = { method: string; path: string };

/**
 * Renders the guild's Integrations with Notion not yet connected. Starting its login answers with
 * a sign-in address, and the server reports `login()` from then on, on the login's own read and on
 * the guild's access read. Runs `check` with the page's helpers and every request the page sent.
 */
async function withNotionCard(
  login: () => Login,
  check: (page: {
    text: () => string;
    press: (label: string) => Promise<void>;
    hint: () => Promise<void>;
    wait: (ms: number) => Promise<void>;
    until: (shown: () => boolean, what: string) => Promise<void>;
    requests: Request[];
    toastTitles: () => string[];
  }) => Promise<void>,
) {
  const window = new Window({ url: "http://localhost/" });
  const globals = {
    window,
    self: window,
    document: window.document,
    scrollTo: window.scrollTo.bind(window),
    // The dialog measures, observes, focuses and dispatches its own events through these.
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
  const requests: Request[] = [];
  let started = false;
  let unmount: (() => Promise<void>) | null = null;
  let clearQueries: (() => void) | null = null;
  try {
    for (const [name, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    const connection = (): McpConnection => ({
      id: "conn_notion",
      status: login() === "connected" ? "connected" : "pending",
      needs_settings: login() === "needs_settings",
    });
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      requests.push({ method, path: url.pathname });
      if (url.pathname === "/api/guilds/g1/access") {
        const access: AgentAccess = {
          tools: [],
          mcp: [notionServer(started ? login() : "none")],
        } as unknown as AgentAccess;
        return Response.json(access);
      }
      if (url.pathname === "/api/mcp/connections" && method === "POST") {
        started = true;
        return Response.json({
          ...connection(),
          status: "pending",
          needs_settings: false,
          authorization_url: "https://notion.example/oauth",
          authorization_host: "notion.example",
        });
      }
      if (url.pathname === "/api/mcp/connections/conn_notion") return Response.json(connection());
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
    const { getToasts } = await import("@guildsrun/ui");
    const { IdentityContext } = await import("../../app/identity");
    const { AccessTools } = await import("./AccessTools");

    // A finite gcTime leaves a timer after the page unmounts that keeps the test running.
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: Infinity },
        mutations: { gcTime: Infinity },
      },
    });
    clearQueries = () => client.clear();
    const router = createRouter({
      routeTree: createRootRoute({
        component: () => createElement(AccessTools, { owner: GUILD, panes: ["connections"] }),
      }),
      history: createMemoryHistory(),
    });
    const mounted = createRoot(document.body.appendChild(document.createElement("div")));
    unmount = () => act(async () => mounted.unmount());
    const settle = (change: () => unknown) =>
      act(async () => {
        await change();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    const wait = (ms: number) => settle(() => new Promise((resolve) => setTimeout(resolve, ms)));
    await settle(async () => {
      await router.load();
      mounted.render(
        createElement(
          IdentityContext.Provider,
          { value: identity },
          createElement(QueryClientProvider, { client }, createElement(RouterProvider, { router })),
        ),
      );
    });
    const until = async (shown: () => boolean, what: string) => {
      for (let tick = 0; tick < 150 && !shown(); tick++) await wait(20);
      assert.ok(shown(), what);
    };
    const text = () => document.body.textContent ?? "";
    await until(() => text().includes("Notion"), "the Notion card");
    await check({
      text,
      press: (label) =>
        settle(() => {
          const target = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
            (candidate) =>
              candidate.getAttribute("aria-label") === label ||
              candidate.textContent?.trim() === label,
          );
          assert.ok(target, `the ${label} button`);
          target.click();
        }),
      // What the provider's sign-in window posts back once the login completes.
      hint: () =>
        settle(() =>
          window.dispatchEvent(
            new window.MessageEvent("message", { data: { type: "oauth_complete", success: true } }),
          ),
        ),
      wait,
      until,
      requests,
      toastTitles: () => getToasts().map((record) => String(record.title)),
    });
  } finally {
    await unmount?.();
    clearQueries?.();
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    for (const [name, descriptor] of nodeGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    Reflect.deleteProperty(globalThis, "React");
    await window.happyDOM.close();
  }
}

const accessReads = (requests: Request[]) =>
  requests.filter((request) => request.path === "/api/guilds/g1/access").length;
const signInOpen = (text: string) => text.includes("Sign in to Notion");

test("a sign-in the login's polling confirms updates the open card in place, once", async () => {
  let login: Login = "pending";
  await withNotionCard(
    () => login,
    async ({ text, press, until, requests, toastTitles }) => {
      assert.ok(!text().includes("Connected"));
      await press("Connect");
      await until(() => signInOpen(text()), "the sign-in dialog");
      await until(() => text().includes("Pending"), "the card reads the pending login");
      const readsWhilePending = accessReads(requests);

      login = "connected";
      await until(() => !signInOpen(text()), "the dialog closes once the login connects");
      await until(() => text().includes("Connected"), "the card reads connected");
      assert.ok(text().includes("Ada's workspace"));
      assert.equal(accessReads(requests), readsWhilePending + 1, "one access read on success");
      assert.equal(text().split("Notion").length - 1, 1, "one Notion card");
      assert.ok(toastTitles().includes("Notion connected"));
    },
  );
});

test("a sign-in that still needs settings shows them on the card, not a ready login", async () => {
  let login: Login = "pending";
  await withNotionCard(
    () => login,
    async ({ text, press, hint, until, requests, toastTitles }) => {
      await press("Connect");
      await until(() => signInOpen(text()), "the sign-in dialog");
      const readsWhilePending = accessReads(requests);

      login = "needs_settings";
      // The window's message refetches the login at once, before the next poll.
      await hint();
      await until(() => !signInOpen(text()), "the dialog closes once the login signs in");
      await until(
        () => text().includes("Save these settings to finish connecting"),
        "the card asks for the settings",
      );
      assert.ok(!text().includes("Connected"));
      assert.equal(accessReads(requests), readsWhilePending + 1, "one access read on success");
      assert.ok(toastTitles().includes("Notion signed in; finish its settings on its card"));
    },
  );
});

test("closing the sign-in reports no success and stops polling the login", async () => {
  await withNotionCard(
    () => "pending",
    async ({ text, press, wait, until, requests, toastTitles }) => {
      const earlierToasts = toastTitles().length;
      await press("Connect");
      await until(() => signInOpen(text()), "the sign-in dialog");
      await press("Close");
      await until(() => !signInOpen(text()), "the dialog closes");
      const polls = () =>
        requests.filter((request) => request.path === "/api/mcp/connections/conn_notion").length;
      const pollsAtClose = polls();
      await wait(2000);
      assert.equal(polls(), pollsAtClose, "no poll after closing");
      assert.ok(!text().includes("Connected"));
      assert.deepEqual(toastTitles().slice(earlierToasts), [], "no success toast");
    },
  );
});
