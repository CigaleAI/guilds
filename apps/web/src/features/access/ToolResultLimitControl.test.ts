import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";
import type { AccessOwner, ToolResultLimit } from "../../api/types/access";
import type { Identity } from "../../api/identity";
import type { OrgRole } from "../../api/types/org";

const KB = 1024;
const ORG: AccessOwner = { scope: "org", id: "o1" };
const GUILD: AccessOwner = { scope: "guild", id: "g1" };

function identity(role: OrgRole): Identity {
  return {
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
      max_file_mib: 30,
      tool_result_max_bytes: 128 * KB,
      role,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
    orgs: [],
  };
}

type Request = { method: string; path: string; body: string };

type Page = {
  text: () => string;
  button: (label: string) => HTMLButtonElement | undefined;
  press: (label: string) => Promise<void>;
  type: (text: string) => Promise<void>;
  /** Presses the button with the label inside the element with the id. */
  pressIn: (id: string, label: string) => Promise<void>;
  until: (shown: () => boolean, what: string) => Promise<void>;
  requests: Request[];
};

type Mount = {
  owner: AccessOwner;
  role: OrgRole;
  /** The limits the organisation holds when the view opens. */
  stored: ToolResultLimit[];
  /** The status a save answers with. */
  saveStatus?: number;
};

/**
 * Mounts the limits of a connector and of one of its tools, as an access view of `owner` shows
 * them, over an API that keeps the organisation's limits.
 */
async function withLimits(mount: Mount, check: (page: Page) => Promise<void>) {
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
  let stored = [...mount.stored];
  let unmount: (() => Promise<void>) | null = null;
  let clearQueries: (() => void) | null = null;
  try {
    for (const [name, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      requests.push({ method, path: url.pathname, body: String(init?.body ?? "") });
      const root = "/api/orgs/o1/tool-result-limits";
      if (url.pathname === root && method === "GET") {
        return Response.json({
          default: 128 * KB,
          limits: stored,
          fixed: [{ catalog_kind: "native_tool", catalog_id: "objective_get", max_bytes: 256 * KB }],
        });
      }
      const [kind, id] = url.pathname.slice(root.length + 1).split("/");
      if (!url.pathname.startsWith(`${root}/`) || !kind || !id) {
        return Response.json({ detail: "Not found" }, { status: 404 });
      }
      const others = stored.filter((limit) => limit.catalog_kind !== kind || limit.catalog_id !== id);
      if (method === "DELETE") {
        stored = others;
        return new Response(null, { status: 204 });
      }
      if ((mount.saveStatus ?? 200) !== 200) {
        return Response.json(
          { detail: "organisation limit reached: tool result bytes" },
          { status: mount.saveStatus ?? 200 },
        );
      }
      const saved = {
        catalog_kind: kind as ToolResultLimit["catalog_kind"],
        catalog_id: id,
        max_bytes: (JSON.parse(String(init?.body)) as { max_bytes: number }).max_bytes,
      };
      stored = [...others, saved];
      return Response.json(saved);
    };
    // The dialog renders for a browser under Node only in a test environment.
    process.env.NODE_ENV = "test";
    // React DOM and the query client tell browser from server when they load.
    const React = await import("react");
    const { act, createElement, Fragment } = React;
    // The design system's components are compiled here, outside Vite, with the classic JSX
    // transform, so they reach React as a global.
    Object.defineProperty(globalThis, "React", { value: React, configurable: true });
    const { createRoot } = await import("react-dom/client");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { IdentityContext } = await import("../../app/identity");
    const { useToolResultLimitOf } = await import("./ToolResultLimitControl");

    function Limits() {
      const limitOf = useToolResultLimitOf(mount.owner);
      return createElement(
        Fragment,
        null,
        createElement("div", { id: "connector" }, limitOf({ kind: "mcp", id: "mcp_notion" }, { inCatalog: true })),
        createElement(
          "div",
          { id: "tool" },
          limitOf({ kind: "mcp_tool", id: "notion_fetch" }, { connectorId: "mcp_notion", inCatalog: true }),
        ),
        createElement(
          "div",
          { id: "outside" },
          limitOf({ kind: "native_tool", id: "browser_open" }, { inCatalog: false }),
        ),
        createElement(
          "div",
          { id: "fixed" },
          limitOf({ kind: "native_tool", id: "objective_get" }, { inCatalog: true }),
        ),
      );
    }

    // A finite gcTime leaves a timer after the view unmounts that keeps the test running.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { gcTime: Infinity } },
    });
    clearQueries = () => client.clear();
    const mounted = createRoot(document.body.appendChild(document.createElement("div")));
    unmount = () => act(async () => mounted.unmount());
    const settle = (change: () => unknown) =>
      act(async () => {
        await change();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    await settle(() =>
      mounted.render(
        createElement(
          IdentityContext.Provider,
          { value: identity(mount.role) },
          createElement(QueryClientProvider, { client }, createElement(Limits)),
        ),
      ),
    );
    const button = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (candidate) => candidate.textContent?.trim() === label,
      );
    const until: Page["until"] = async (shown, what) => {
      for (let tick = 0; tick < 60 && !shown(); tick++) {
        await settle(() => new Promise((resolve) => setTimeout(resolve, 20)));
      }
      assert.ok(shown(), what);
    };
    await check({
      text: () => document.body.textContent ?? "",
      button,
      press: (label) =>
        settle(() => {
          const target = button(label);
          assert.ok(target, `the ${label} button`);
          target.click();
        }),
      type: (text) =>
        settle(() => {
          const input = document.querySelector<HTMLInputElement>('input[type="number"]');
          assert.ok(input, "the limit field");
          Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, text);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }),
      pressIn: (id, label) =>
        settle(() => {
          const target = [...document.querySelectorAll<HTMLButtonElement>(`#${id} button`)].find(
            (candidate) => candidate.textContent?.trim() === label,
          );
          assert.ok(target, `the ${label} button of ${id}`);
          target.click();
        }),
      until,
      requests,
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

const inside = (id: string) => document.getElementById(id)?.textContent ?? "";
const writes = (requests: Request[]) => requests.filter((request) => request.method !== "GET");

test("an owner sets a tool's limit and returns it to its connector's", async () => {
  const stored: ToolResultLimit[] = [
    { catalog_kind: "mcp", catalog_id: "mcp_notion", max_bytes: 16 * KB },
  ];
  await withLimits({ owner: ORG, role: "owner", stored }, async (page) => {
    await page.until(() => inside("tool").includes("Results up to"), "the limits load");
    assert.match(inside("connector"), /Results up to 16 KB, set on the connector/);
    assert.match(inside("tool"), /Results up to 16 KB, set on the connector/);
    assert.match(inside("outside"), /Results up to 128 KB, the organisation's/);
    assert.equal(
      document.querySelectorAll("#outside button").length,
      0,
      "a tool the binding catalog does not hold takes no limit of its own",
    );
    assert.equal(document.querySelectorAll("#tool button").length, 1, "a tool without its own limit has none to remove");
    assert.match(inside("fixed"), /Results up to 256 KB, fixed for this tool/);
    assert.equal(document.querySelectorAll("#fixed button").length, 0, "a tool whose cap is fixed takes no limit");

    await page.pressIn("tool", "Set limit");
    await page.until(() => page.text().includes("Tool result limit of notion_fetch"), "the dialog opens");
    await page.type("2");
    assert.match(page.text(), /From 4 to 256 KB\./);
    assert.equal(page.button("Save")?.disabled, true);
    await page.type("8");
    await page.press("Save");
    await page.until(() => inside("tool").includes("8 KB"), "the tool shows its own limit");
    assert.match(inside("tool"), /Results up to 8 KB, set on the tool/);
    assert.deepEqual(writes(page.requests), [
      {
        method: "PUT",
        path: "/api/orgs/o1/tool-result-limits/mcp_tool/notion_fetch",
        body: JSON.stringify({ max_bytes: 8 * KB }),
      },
    ]);

    await page.pressIn("tool", "Use default");
    await page.until(() => inside("tool").includes("16 KB"), "the tool takes its connector's limit again");
    assert.equal(writes(page.requests).at(-1)?.method, "DELETE");
    assert.equal(writes(page.requests).at(-1)?.path, "/api/orgs/o1/tool-result-limits/mcp_tool/notion_fetch");
  });
});

test("a limit the organisation's plan refuses says why and stays open", async () => {
  await withLimits({ owner: ORG, role: "admin", stored: [], saveStatus: 409 }, async (page) => {
    await page.until(() => inside("connector").includes("Results up to"), "the limits load");
    await page.pressIn("connector", "Set limit");
    await page.until(() => page.text().includes("Tool result limit of mcp_notion"), "the dialog opens");
    await page.type("256");
    await page.press("Save");
    await page.until(() => page.text().includes("Couldn't save the limit"), "the refusal shows");
    assert.match(page.text(), /organisation limit reached: tool result bytes/);
    assert.match(inside("connector"), /Results up to 128 KB, the organisation's/);
  });
});

test("a member reads the limits and sets none; a narrower scope shows none", async () => {
  await withLimits({ owner: ORG, role: "member", stored: [] }, async (page) => {
    await page.until(() => inside("tool").includes("Results up to"), "the limits load");
    assert.equal(document.querySelectorAll("button").length, 0);
  });
  await withLimits({ owner: GUILD, role: "owner", stored: [] }, async (page) => {
    await page.until(() => true, "the view settles");
    assert.equal(page.text(), "");
    assert.deepEqual(page.requests, []);
  });
});
