import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryClient } from "@tanstack/react-query";
import { Window } from "happy-dom";
import type { RouteComponent } from "@tanstack/react-router";
import type { Root } from "react-dom/client";
import type { Identity } from "../../../api/identity";
import type { Agent } from "../../../api/types/agents";
import type { Guild } from "../../../api/types/guilds";
import type { JsonObject, JsonValue } from "../../../api/wire";
import { inboxRequest } from "../../requests/testRequests";
import { listFilterOf } from "../../objectives/objectives";
import { objective } from "../../objectives/testObjectives";

/** Operator Ada (`u1`) of organisation `o1`. */
const identity: Identity = {
  mode: "compat-cookie",
  user: {
    id: "u1",
    name: "Ada",
    email: null,
    image: null,
    timezone: null,
    color: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    issue_alert_severity: "low",
    platform_admin: false,
  },
  org: {
    id: "o1",
    name: "Org",
    slug: "org",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    max_file_mib: 30,
    tool_result_max_bytes: 65536,
    role: "owner",
  },
  orgs: [],
};

/** Guild `guild_1`, operated by Ada and Grace. */
const guild: Guild = {
  id: "guild_1",
  name: "research",
  about: "",
  description: "",
  max_agents: 8,
  git_author_email: "",
  visibility: "org",
  operators: [
    { user_id: "u1", name: "Ada", role: "admin" },
    { user_id: "u2", name: "Grace", role: "operator" },
  ],
  routines_enabled: true,
  keep_tool_result_generations: 1,
};

/** An agent of `guild_1`. */
function agent(id: string, name: string): Agent {
  return {
    id,
    guild_id: "guild_1",
    name,
    focus: "",
    avatar_shape: "",
    avatar_color: "#1fafd1",
    browser: false,
    model_source: "key",
    machine_id: "m1",
    machine: { id: "m1", name: "default", box: "standard" },
    generating: false,
  };
}

/** A page of the guild the test mounts: its path under `/guilds/$guildId`, and what it reads from its address. */
type TestPage = {
  path: string;
  component?: RouteComponent;
  validateSearch?: (search: JsonObject) => JsonObject;
};

/** A request the app made while a test ran. */
type SentRequest = { method: string; path: string; body: JsonValue | undefined };

/** The app as a test drives it. */
type TestApp = {
  /** The page, and the dialogs it opens. */
  document: Document;
  container: HTMLElement;
  client: QueryClient;
  /** Every request the app made, in order. */
  sent: SentRequest[];
  /** The address the router is at, with its search. */
  address: () => string;
  /** Lets reads, renders and effects finish. */
  settle: () => Promise<void>;
  click: (element: Element | null | undefined) => Promise<void>;
  /** Types `text` into a field as the operator does, replacing what it holds. */
  type: (element: Element | null | undefined, text: string) => Promise<void>;
  /** Chooses `value` in a picker, through the native select it keeps for forms. */
  choose: (select: Element | null | undefined, value: string) => Promise<void>;
  /** Opens a picker and takes the option whose label is `label`, or matches it. */
  pick: (picker: Element | null | undefined, label: string | RegExp) => Promise<void>;
  /** Presses the mouse button on an element, as picking a suggestion does. */
  press: (element: Element | null | undefined) => Promise<void>;
  /** Submits the form a field belongs to. */
  submit: (field: Element | null | undefined) => Promise<void>;
  /** The first button whose text or accessible name is `name`. */
  button: (name: string) => Element | undefined;
};

/** What the server answers a request with: a JSON body, or a refusal with its status. */
type TestReply = JsonValue | { status: number; detail: JsonValue };

function isRefusal(reply: TestReply): reply is { status: number; detail: JsonValue } {
  return typeof reply === "object" && reply !== null && "status" in reply && "detail" in reply;
}

/**
 * Mounts pages of `guild_1` at `address` under a memory router, a query client and Ada's identity,
 * with `answer` standing for the server, runs `check`, and restores the globals. The pages are
 * loaded once the window is in place, since the router tells browser from server as it loads.
 * `answer` returns undefined for a request the test does not expect, which the app sees as a 404.
 */
async function withGuildPages(
  address: string,
  loadPages: () => Promise<readonly TestPage[]>,
  answer: (request: SentRequest) => TestReply | undefined,
  check: (app: TestApp) => Promise<void>,
): Promise<void> {
  const window = new Window({ url: `http://localhost${address}` });
  const sent: SentRequest[] = [];
  const fetchFromTest = async (input: string | URL | Request, options?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const request: SentRequest = {
      method: options?.method ?? "GET",
      path: `${url.pathname}${url.search}`,
      body: typeof options?.body === "string" ? (JSON.parse(options.body) as JsonValue) : undefined,
    };
    sent.push(request);
    const reply = answer(request);
    if (reply === undefined) return Response.json({ detail: "not found" }, { status: 404 });
    return isRefusal(reply)
      ? Response.json({ detail: reply.detail }, { status: reply.status })
      : Response.json(reply);
  };
  const globals = {
    window,
    self: window,
    document: window.document,
    navigator: window.navigator,
    localStorage: window.localStorage,
    scrollTo: window.scrollTo.bind(window),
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
    HTMLSelectElement: window.HTMLSelectElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    DocumentFragment: window.DocumentFragment,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    FocusEvent: window.FocusEvent,
    KeyboardEvent: window.KeyboardEvent,
    MouseEvent: window.MouseEvent,
    PointerEvent: window.PointerEvent,
    fetch: fetchFromTest,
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
    // React DOM, the query client, and the router tell browser from server when they load.
    const React = await import("react");
    const { act, createElement } = React;
    // The design system's components reach React as a global outside Vite.
    Object.defineProperty(globalThis, "React", { value: React, configurable: true });
    const { createRoot } = await import("react-dom/client");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } =
      await import("@tanstack/react-router");
    const { IdentityContext } = await import("../../../app/identity");
    const { Toaster, TooltipProvider } = await import("@guildsrun/ui");
    const pages = await loadPages();

    const client = new QueryClient({
      // A mutation kept for its default five minutes would hold the test's process open.
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { gcTime: Infinity },
      },
    });
    queries = client;
    const rootRoute = createRootRoute();
    const guildRoute = createRoute({ getParentRoute: () => rootRoute, path: "guilds/$guildId" });
    const router = createRouter({
      routeTree: rootRoute.addChildren([
        guildRoute.addChildren(
          pages.map((page) =>
            createRoute({
              getParentRoute: () => guildRoute,
              path: page.path,
              ...(page.component ? { component: page.component } : {}),
              ...(page.validateSearch ? { validateSearch: page.validateSearch } : {}),
            }),
          ),
        ),
      ]),
      history: createMemoryHistory({ initialEntries: [address] }),
    });
    const container = window.document.createElement("div");
    window.document.body.appendChild(container);
    const mounted = createRoot(container as unknown as HTMLElement);
    root = mounted;
    const settle = () =>
      act(async () => {
        for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setTimeout(r, 0));
      });
    await act(async () => {
      await router.load();
      mounted.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            IdentityContext.Provider,
            { value: identity },
            createElement(
              TooltipProvider,
              null,
              createElement(RouterProvider, { router }),
              createElement(Toaster),
            ),
          ),
        ),
      );
    });
    await settle();
    const page = window.document as unknown as Document;
    await check({
      document: page,
      container: container as unknown as HTMLElement,
      client,
      sent,
      address: () => router.state.location.href,
      settle,
      click: async (element) => {
        if (!element) throw new Error("nothing to click");
        await act(async () => {
          (element as unknown as HTMLElement).click();
        });
        await settle();
      },
      type: async (element, text) => {
        if (!element) throw new Error("nothing to type in");
        const field = element as unknown as HTMLInputElement;
        const proto = Object.getPrototypeOf(field) as object;
        await act(async () => {
          Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(field, text);
          field.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
        });
        await settle();
      },
      choose: async (element, value) => {
        if (!element) throw new Error("nothing to choose in");
        const select = element as unknown as HTMLSelectElement;
        await act(async () => {
          select.value = value;
          select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
        });
        await settle();
      },
      pick: async (picker, label) => {
        if (!picker) throw new Error("no picker to open");
        await act(async () => (picker as unknown as HTMLElement).click());
        await settle();
        const option = [...page.querySelectorAll('[role="option"]')].find((candidate) => {
          const shown = candidate.textContent?.trim() ?? "";
          return typeof label === "string" ? shown === label : label.test(shown);
        });
        if (!option) throw new Error(`no option ${label}`);
        await act(async () => (option as unknown as HTMLElement).click());
        await settle();
      },
      press: async (element) => {
        if (!element) throw new Error("nothing to press");
        await act(async () => {
          element.dispatchEvent(
            new window.MouseEvent("mousedown", { bubbles: true, cancelable: true }) as unknown as Event,
          );
        });
        await settle();
      },
      submit: async (field) => {
        const form = field?.closest("form");
        if (!form) throw new Error("no form to submit");
        await act(async () => {
          form.dispatchEvent(
            new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
          );
        });
        await settle();
      },
      button: (name) =>
        [...page.querySelectorAll("button, a")].find(
          (candidate) =>
            candidate.textContent?.trim() === name || candidate.getAttribute("aria-label") === name,
        ),
    });
  } finally {
    if (root) {
      const mounted = root;
      const { act } = await import("react");
      await act(async () => mounted.unmount());
    }
    const { focusManager } = await import("@tanstack/react-query");
    focusManager.setFocused(undefined);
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
}

const agents = [agent("agent_1", "scout"), agent("agent_2", "writer")];

/** The reads every page of the guild makes, answered for `guild_1`. */
function guildReads(request: SentRequest): TestReply | undefined {
  if (request.method !== "GET") return undefined;
  if (request.path === "/api/guilds/guild_1") return guild;
  if (request.path === "/api/guilds/guild_1/agents") return agents;
  if (request.path === "/api/guilds/guild_1/requests") return [];
  return undefined;
}

/** The Objectives tab and the page of one objective, as the app's router mounts them. */
async function objectivePages(): Promise<TestPage[]> {
  const { ObjectivesTab } = await import("./ObjectivesTab");
  const { ObjectivePage } = await import("./ObjectivePage");
  return [
    { path: "/" },
    {
      path: "objectives",
      component: ObjectivesTab,
      validateSearch: (search) => (search.show ? { show: listFilterOf(String(search.show)) } : {}),
    },
    { path: "objectives/$objectiveId", component: ObjectivePage },
    { path: "agents/$agentId" },
  ];
}

const text = (element: Element | null | undefined) => element?.textContent ?? "";

test("the Objectives tab lists what the filter in the address keeps, and counts the active ones", async () => {
  const blocked = objective("o1", {
    state: "blocked",
    state_before_blocked: "open",
    waiting_on: { kind: "agent", agent_id: null, agent_name: "writer" },
    operator: { user_id: null, name: "Grace", on_roster: false },
  });
  const answer = (request: SentRequest) => {
    if (request.path === "/api/guilds/guild_1/objectives?state=closed") {
      return { objectives: [objective("o2", { title: "Old work", state: "done" })], next_before: null, active_count: 1 };
    }
    if (request.path === "/api/guilds/guild_1/objectives?state=active") {
      return { objectives: [blocked], next_before: null, active_count: 1 };
    }
    return guildReads(request);
  };
  await withGuildPages("/guilds/guild_1/objectives", objectivePages, answer, async (app) => {
    const row = app.container.querySelector('a[href="/guilds/guild_1/objectives/o1"]');
    assert.match(text(row), /Ship the export/);
    assert.match(text(row), /Blocked/);
    assert.match(text(row), /waits on writer \(deleted\)/);
    assert.match(text(row), /CSV export of every table/);
    assert.match(text(row), /In charge: scout/);
    assert.match(text(row), /Operator: Grace \(left the guild\)/);
    assert.match(text(app.button("Active1")), /Active/);
  });
  await withGuildPages("/guilds/guild_1/objectives?show=closed", objectivePages, answer, async (app) => {
    assert.match(text(app.container), /Old work/);
    assert.doesNotMatch(text(app.container), /Ship the export/);
    assert.ok(app.sent.some((request) => request.path.endsWith("/objectives?state=closed")));
  });
});

test("New objective is for its creator when they operate the guild, and opens the objective it posts", async () => {
  const opened = objective("o9", { title: "Ship the export" });
  const answer = (request: SentRequest): TestReply | undefined => {
    if (request.method === "POST" && request.path === "/api/guilds/guild_1/objectives") {
      return { objective: opened, message: { seq: 7 } };
    }
    if (request.path.startsWith("/api/guilds/guild_1/objectives?")) {
      return { objectives: [], next_before: null, active_count: 0 };
    }
    return guildReads(request);
  };
  await withGuildPages("/guilds/guild_1/objectives", objectivePages, answer, async (app) => {
    assert.match(text(app.container), /No active objectives/);
    await app.click(app.button("New objective"));
    const dialog = app.document.querySelector('[role="dialog"]');
    assert.match(text(dialog), /Ada \(you\)/, "the creator operates the guild, so the work is for them");
    const [title, summary] = [...(dialog?.querySelectorAll("input") ?? [])];
    await app.type(title, "Ship the export");
    await app.type(summary, "CSV export of every table");
    await app.type(dialog?.querySelector("textarea"), "Export every table as CSV.");
    assert.equal(app.button("Open objective")?.hasAttribute("disabled"), true, "no agent in charge yet");
    await app.choose(dialog?.querySelector("select"), "agent_2");
    await app.click(app.button("Open objective"));
    assert.deepEqual(app.sent.find((request) => request.method === "POST")?.body, {
      title: "Ship the export",
      summary: "CSV export of every table",
      brief: "Export every table as CSV.",
      agent_id: "agent_2",
      operator_user_id: "u1",
    });
    assert.equal(app.address(), "/guilds/guild_1/objectives/o9");
  });
});

const ada = { type: "user", id: "u1", name: "Ada" } as const;
const scout = { type: "agent", id: "agent_1", name: "scout" } as const;

const whole = objective("o1", {
  links: [{ label: "Pull request", url: "https://github.com/acme/app/pull/4" }],
  spec: "Use the streaming writer.",
  spec_bytes: 25,
  spec_version: 2,
  revisions: [
    {
      version: 1,
      content: "Use a buffer.",
      replaced_by: scout,
      replaced_at: "2026-01-02T10:00:00.000Z",
    },
  ],
  brief: [
    {
      id: "entry_1",
      position: 1,
      text: "Export every table",
      source_guild_seq: 4,
      source_in_chat: true,
      created_by: ada,
      updated_by: scout,
      created_at: "2026-01-01T10:00:00.000Z",
      updated_at: "2026-01-02T10:00:00.000Z",
    },
    {
      id: "entry_2",
      position: 2,
      text: "Keep the column order",
      source_guild_seq: 5,
      source_in_chat: false,
      created_by: scout,
      updated_by: scout,
      created_at: "2026-01-01T11:00:00.000Z",
      updated_at: "2026-01-01T11:00:00.000Z",
    },
  ],
});

const timelineRows = [
  {
    kind: "activity",
    at: "2026-01-03T10:00:00.000Z",
    activity: {
      id: "act_2",
      objective_id: "o1",
      actor: scout,
      run_id: "run_1",
      tool_call_id: "call_9",
      source_guild_seq: 4,
      source_in_chat: true,
      reason: "the buffer ran out of memory",
      values: { kind: "spec_changed", version: 2, bytes: 25 },
      created_at: "2026-01-03T10:00:00.000Z",
    },
  },
  {
    kind: "message",
    at: "2026-01-02T10:00:00.000Z",
    message: {
      id: 6,
      seq: 6,
      author_type: "user",
      author_name: "Ada",
      author_agent_id: null,
      source_run_id: null,
      reply_to_seq: null,
      content: "Please keep the headers",
      tagged: [],
      tagged_agent_ids: [],
      tagged_user_ids: [],
      request_id: null,
      answer_to_request_id: null,
      objective_id: "o1",
      created_at: "2026-01-02T10:00:00.000Z",
    },
  },
];

const linkedRuns = [
  {
    run_id: "run_1",
    agent_id: "agent_1",
    agent_name: "scout",
    kind: "group",
    status: "active",
    cost_usd: 0.42,
    created_at: "2026-01-03T09:00:00.000Z",
    linked_at: "2026-01-03T10:00:00.000Z",
  },
];

/** The server of objective `o1`: its reads, and `write` for everything that changes it. */
function objectiveServer(write: (request: SentRequest) => TestReply | undefined) {
  return (request: SentRequest): TestReply | undefined => {
    const path = request.path.replace("/api/guilds/guild_1/objectives/o1", "");
    if (path === request.path) return guildReads(request);
    if (request.method !== "GET") return write({ ...request, path });
    if (path === "") return whole;
    if (path === "/runs") return linkedRuns;
    if (path.startsWith("/timeline")) {
      const kind = path.includes("show=messages") ? "message" : path.includes("show=changes") ? "activity" : null;
      return { rows: timelineRows.filter((row) => kind === null || row.kind === kind), next_before: null };
    }
    return undefined;
  };
}

const hrefs = (root: ParentNode, label: string) =>
  [...root.querySelectorAll("a")]
    .filter((link) => link.textContent?.trim() === label)
    .map((link) => link.getAttribute("href"));

test("an objective's page shows who wrote each part, each link's host, and each size against its limit", async () => {
  await withGuildPages(
    "/guilds/guild_1/objectives/o1",
    objectivePages,
    objectiveServer(() => undefined),
    async (app) => {
      const page = app.container;
      assert.equal(text(page.querySelector("h1")), "Ship the export");
      assert.deepEqual(hrefs(page, "Message about this"), ["/guilds/guild_1?objective=o1"]);

      const link = page.querySelector('a[href="https://github.com/acme/app/pull/4"]');
      assert.equal(text(link), "Pull request");
      assert.match(text(link?.parentElement), /github\.com/, "the host stands beside the label");
      assert.match(text(page), /1 of 20/);

      const [first, second] = [...page.querySelectorAll("article")];
      assert.match(text(first), /Operator.*Ada wrote it/);
      assert.match(text(first), /agent scout changed it last/);
      assert.match(text(second), /Agent.*scout wrote it/);
      assert.doesNotMatch(text(second), /changed it last/);
      assert.deepEqual(
        hrefs(page, "Source message"),
        ["/guilds/guild_1?seq=4", "/guilds/guild_1?seq=4"],
        "a brief entry and an activity entry cite messages the chat still holds, and no other",
      );
      assert.match(text(page), /0\.1 of 8 KB in 2 of 20 entries/);
      assert.match(text(page), /0\.1 of 32 KB/);

      assert.match(text(page), /Saved the spec as v2/);
      assert.match(text(page), /Reason: the buffer ran out of memory/);
      assert.deepEqual(hrefs(page, "Open the run"), ["/guilds/guild_1/agents/agent_1?run=run_1&call=call_9"]);
      assert.deepEqual(hrefs(page, "Open in chat"), ["/guilds/guild_1?seq=6"]);
      assert.match(text(page), /Please keep the headers/);

      const run = page.querySelector('a[href="/guilds/guild_1/agents/agent_1?run=run_1"]');
      assert.match(text(run), /scout.*Group chat.*Open.*\$0\.42/);

      await app.click(app.button("Messages"));
      assert.doesNotMatch(text(page), /Saved the spec as v2/);
      assert.match(text(page), /Please keep the headers/);
      await app.click(app.button("Changes"));
      assert.match(text(page), /Saved the spec as v2/);
      assert.doesNotMatch(text(page), /Please keep the headers/);
    },
  );
});

test("an objective that is not the guild's says so", async () => {
  await withGuildPages("/guilds/guild_1/objectives/o404", objectivePages, guildReads, async (app) => {
    assert.match(text(app.container), /This objective isn't here/);
  });
});

test("setting an objective blocked asks what it waits on, and the other fields save as they change", async () => {
  const writes: SentRequest[] = [];
  const server = objectiveServer((request) => {
    writes.push(request);
    return whole;
  });
  await withGuildPages("/guilds/guild_1/objectives/o1", objectivePages, server, async (app) => {
    const [state, inCharge, operator] = [
      ...app.container.querySelectorAll('header [role="combobox"]'),
    ];
    await app.pick(state, "In review");
    await app.pick(inCharge, "writer");
    await app.pick(operator, "Grace");
    assert.deepEqual(
      writes.map((request) => request.body),
      [{ state: "in_review" }, { agent_id: "agent_2" }, { operator_user_id: "u2" }],
    );

    await app.pick(state, "Blocked");
    assert.equal(writes.length, 3, "blocked is not saved before what it waits on is said");
    const dialog = app.document.querySelector('[role="dialog"]');
    assert.match(text(dialog), /wait/i);
    await app.type(dialog?.querySelector("input[placeholder]"), "the vendor's reply");
    await app.click(app.button("Block the objective"));
    assert.deepEqual(writes.at(-1)?.body, {
      state: "blocked",
      waiting_on: { text: "the vendor's reply" },
    });

    await app.click(app.button("Remove the link Pull request"));
    assert.deepEqual(writes.at(-1)?.body, { remove_links: ["https://github.com/acme/app/pull/4"] });
  });
});

test("the brief takes a new entry, a changed one and a removal, and a refused write shows the server's sizes", async () => {
  const writes: SentRequest[] = [];
  const server = objectiveServer((request) => {
    writes.push(request);
    return request.method === "POST"
      ? { status: 422, detail: "brief would be 8.4 KB; the limit is 8 KB and it is 7.9 KB now." }
      : whole;
  });
  await withGuildPages("/guilds/guild_1/objectives/o1", objectivePages, server, async (app) => {
    await app.click(app.button("Add an entry"));
    await app.type(app.container.querySelector('textarea[aria-label="Brief entry"]'), "Quote every cell");
    assert.match(text(app.container), /16 of 2 KB|0\.1 of 2 KB/);
    await app.click(app.button("Add entry"));
    assert.deepEqual(writes.at(-1), { method: "POST", path: "/brief", body: { text: "Quote every cell" } });
    assert.match(
      text(app.document.body),
      /brief would be 8\.4 KB; the limit is 8 KB and it is 7\.9 KB now\./,
      "the refusal shows the limit and both sizes",
    );
    await app.click(app.button("Cancel"));

    await app.click(app.button("Edit this entry"));
    await app.type(app.container.querySelector('textarea[aria-label="Brief entry"]'), "Export all tables");
    await app.click(app.button("Save"));
    assert.deepEqual(writes.at(-1), {
      method: "PATCH",
      path: "/brief/entry_1",
      body: { text: "Export all tables" },
    });

    await app.click(app.button("Remove this entry"));
    await app.click(app.button("Remove entry"));
    assert.deepEqual(writes.at(-1)?.method, "DELETE");
    assert.equal(writes.at(-1)?.path, "/brief/entry_1");
  });
});

test("a note is one line added to the activity", async () => {
  const writes: SentRequest[] = [];
  const server = objectiveServer((request) => {
    writes.push(request);
    return whole;
  });
  await withGuildPages("/guilds/guild_1/objectives/o1", objectivePages, server, async (app) => {
    await app.click(app.button("Add a note"));
    await app.type(app.container.querySelector('input[aria-label="Note"]'), "Vendor confirmed the format");
    assert.match(text(app.container), /27 of 200 bytes/);
    await app.click(app.button("Add note"));
    assert.deepEqual(writes.at(-1), {
      method: "POST",
      path: "/notes",
      body: { reason: "Vendor confirmed the format" },
    });
  });
});

test("the spec saves from the version it was edited from, and a write made meanwhile keeps the operator's text", async () => {
  const writes: SentRequest[] = [];
  let live = whole;
  const theirs = { ...whole, spec: "Use a queue.", spec_version: 3 };
  const reads = objectiveServer((request) => {
    writes.push(request);
    // Another write landed first: the save is stale, and the objective now reads as theirs.
    if (live === whole) {
      live = theirs;
      return { status: 409, detail: "version conflict" };
    }
    live = { ...theirs, spec: String(Reflect.get(Object(request.body), "content")), spec_version: 4 };
    return live;
  });
  const server = (request: SentRequest) =>
    request.method === "GET" && request.path === "/api/guilds/guild_1/objectives/o1"
      ? live
      : reads(request);
  await withGuildPages("/guilds/guild_1/objectives/o1", objectivePages, server, async (app) => {
    const editor = () => app.container.querySelector('textarea[aria-label="Spec"]');
    await app.type(editor(), "Use the streaming writer, in chunks.");
    await app.click(app.button("Save"));
    assert.deepEqual(writes.at(-1), {
      method: "PUT",
      path: "/spec",
      body: { content: "Use the streaming writer, in chunks.", expected_version: 2 },
    });
    assert.ok(app.button("Compare") && app.button("Use theirs"), "the banner offers the three ways out");
    assert.equal(
      Reflect.get(Object(editor()), "value"),
      "Use the streaming writer, in chunks.",
      "the operator's text is kept",
    );

    await app.click(app.button("Compare"));
    assert.match(text(app.container), /Use a queue\./);
    await app.click(app.button("Keep mine"));
    assert.equal(app.button("Use theirs"), undefined);
    await app.click(app.button("Save"));
    assert.deepEqual(writes.at(-1)?.body, {
      content: "Use the streaming writer, in chunks.",
      expected_version: 3,
    });
    assert.match(text(app.document.body), /Spec saved as v4/);
  });
});

test("Use theirs drops the edit for the spec as saved", async () => {
  let live = whole;
  const reads = objectiveServer(() => {
    live = { ...whole, spec: "Use a queue.", spec_version: 3 };
    return { status: 409, detail: "version conflict" };
  });
  const server = (request: SentRequest) =>
    request.method === "GET" && request.path === "/api/guilds/guild_1/objectives/o1"
      ? live
      : reads(request);
  await withGuildPages("/guilds/guild_1/objectives/o1", objectivePages, server, async (app) => {
    const editor = () => app.container.querySelector('textarea[aria-label="Spec"]');
    await app.type(editor(), "Mine");
    await app.click(app.button("Save"));
    await app.click(app.button("Use theirs"));
    assert.equal(Reflect.get(Object(editor()), "value"), "Use a queue.");
  });
});

test("a spec over its limit is refused with the limit and both sizes, and the text stays", async () => {
  const refusal =
    "spec would be 35.2 KB; the limit is 32 KB and it is 30.1 KB now. Condense it before adding to it.";
  const server = objectiveServer(() => ({ status: 422, detail: refusal }));
  await withGuildPages("/guilds/guild_1/objectives/o1", objectivePages, server, async (app) => {
    const editor = app.container.querySelector('textarea[aria-label="Spec"]');
    await app.type(editor, "x".repeat(2048));
    assert.match(text(app.container), /2 of 32 KB/);
    await app.click(app.button("Save"));
    assert.match(text(app.document.body), /spec would be 35\.2 KB; the limit is 32 KB and it is 30\.1 KB now/);
    assert.equal(String(Reflect.get(Object(editor), "value")).length, 2048);
    assert.equal(app.button("Use theirs"), undefined, "a refusal for size is no conflict");
  });
});

test("an earlier version of the spec is read, compared with the live one, and restored as a new version", async () => {
  const writes: SentRequest[] = [];
  const server = objectiveServer((request) => {
    writes.push(request);
    return { ...whole, spec: "Use a buffer.", spec_version: 3 };
  });
  await withGuildPages("/guilds/guild_1/objectives/o1", objectivePages, server, async (app) => {
    const versions = [...app.container.querySelectorAll('[role="combobox"]')].find((picker) =>
      /v2 · live/.test(text(picker)),
    );
    await app.pick(versions, /^v1 /);
    assert.match(text(app.container), /Use a buffer\./);
    assert.equal(app.container.querySelector('textarea[aria-label="Spec"]'), null, "a past version is read only");
    await app.click(app.button("Compare with live"));
    assert.match(text(app.container), /Use the streaming writer\./);
    await app.click(app.button("Restore v1"));
    await app.click(app.button("Restore"));
    assert.deepEqual(writes.at(-1)?.body, { content: "Use a buffer.", expected_version: 2 });
    assert.match(text(app.document.body), /Restored as v3/);
  });
});

/** A chat message of `guild_1` by scout, and the fields a test changes. */
function chatMessage(seq: number, fields: JsonObject = {}): JsonObject {
  return {
    id: seq,
    seq,
    author_type: "agent",
    author_name: "scout",
    author_agent_id: "agent_1",
    source_run_id: null,
    reply_to_seq: null,
    content: `message ${seq}`,
    tagged: [],
    tagged_agent_ids: [],
    tagged_user_ids: [],
    request_id: null,
    answer_to_request_id: null,
    objective_id: null,
    created_at: "2026-01-02T10:00:00.000Z",
    ...fields,
  };
}

const chatState = {
  guild_id: "guild_1",
  chat_seq: 2,
  agent_message_count: 0,
  agent_message_limit: 20,
  dispatching: false,
  pending_agent_count: 0,
  active_agents: [],
  limit_reached: false,
  errors: [],
  seen_through_seq: 2,
};

const closed = objective("o2", { title: "Old work", state: "done" });
const active = objective("o1", {
  state: "blocked",
  state_before_blocked: "open",
  waiting_on: { kind: "other", text: "the vendor's reply" },
});

/** A request that waits for Ada's answer, its question linked to `o1`. */
const awaited = inboxRequest("r1", {
  guild_name: "research",
  objective_id: "o1",
  objective_title: "Ship the export",
});

/** The group chat of `guild_1` beside its Objectives panel, as the app's router mounts them. */
async function chatPages(): Promise<TestPage[]> {
  const { GuildChatPage } = await import("../GuildWorkspace");
  return [
    { path: "/", component: GuildChatPage, validateSearch: (search) => search },
    { path: "objectives" },
    { path: "objectives/$objectiveId" },
    { path: "agents/$agentId" },
  ];
}

/** The server of the chat: two messages, the first linked to `o1`; `posts` collects what is posted. */
function chatServer(posts: JsonValue[]) {
  return (request: SentRequest): TestReply | undefined => {
    if (request.method === "POST" && request.path.endsWith("/group-chat/messages")) {
      posts.push(request.body ?? null);
      return chatMessage(3, { author_type: "user", author_name: "Ada", author_agent_id: null });
    }
    if (request.method === "POST" && request.path.endsWith("/group-chat/read")) {
      return { seen_through_seq: 2 };
    }
    if (request.path === "/api/guilds/guild_1/group-chat") return chatState;
    if (request.path === "/api/guilds/guild_1/group-chat/messages") {
      return [chatMessage(1, { objective_id: "o1" }), chatMessage(2)];
    }
    if (request.path === "/api/orgs/o1/members") return [];
    if (request.path === "/api/notifications") {
      return { issues: [], disabling: [], requests: [awaited], unread: [] };
    }
    if (request.path === "/api/guilds/guild_1/objectives?state=active") {
      return { objectives: [active], next_before: null, active_count: 1 };
    }
    if (request.path === "/api/guilds/guild_1/objectives?state=all") {
      return { objectives: [active, closed], next_before: null, active_count: 1 };
    }
    return guildReads(request);
  };
}

test("the panel beside the chat lists the active objectives, and collapses for its guild alone", async () => {
  await withGuildPages("/guilds/guild_1", chatPages, chatServer([]), async (app) => {
    const panel = () => app.container.querySelector('aside[aria-label="Objectives"]');
    const row = panel()?.querySelector('a[href="/guilds/guild_1/objectives/o1"]');
    assert.match(text(row), /Ship the export/);
    assert.match(text(row), /Blocked/);
    assert.match(text(row), /waits on the vendor's reply/);
    assert.match(text(row), /scout/);
    assert.doesNotMatch(text(panel()), /Old work/, "a closed objective is not in the panel");
    assert.ok(app.button("New objective"));

    await app.click(app.button("Hide the objectives"));
    assert.equal(panel()?.querySelector("a"), null);
    assert.equal(
      localStorage.getItem("guilds-objectives-panel-collapsed:guild_1"),
      "true",
    );
    await app.click(app.button("Show the objectives"));
    assert.match(text(panel()), /Ship the export/);
  });
});

test("a linked message carries a chip that opens its objective", async () => {
  await withGuildPages("/guilds/guild_1", chatPages, chatServer([]), async (app) => {
    const first = app.container.querySelector('[data-seq="1"]');
    const chip = first?.querySelector('a[href="/guilds/guild_1/objectives/o1"]');
    assert.equal(text(chip), "Ship the export");
    assert.equal(app.container.querySelector('[data-seq="2"] a[href*="/objectives/"]'), null);
  });
});

test("# in the composer lists the active objectives, and the message posts linked to the one picked", async () => {
  const posts: JsonValue[] = [];
  await withGuildPages("/guilds/guild_1", chatPages, chatServer(posts), async (app) => {
    const box = app.container.querySelector('textarea[aria-label="Message research"]');
    await app.type(box, "About #Ship");
    const options = [...app.document.querySelectorAll('[role="listbox"][aria-label="Objective"] [role="option"]')];
    assert.deepEqual(options.map((option) => text(option)), ["Ship the exportBlocked"]);
    await app.press(options[0]);
    assert.equal(Reflect.get(Object(box), "value"), "About #Ship the export ");
    assert.match(text(app.container), /About the objective/);
    await app.submit(box);
    assert.deepEqual(posts, [{ content: "About #Ship the export", objective_id: "o1" }]);
  });
});

test("a reply shows the objective it takes, and posts with none once the operator removes it", async () => {
  const posts: JsonValue[] = [];
  await withGuildPages("/guilds/guild_1", chatPages, chatServer(posts), async (app) => {
    const box = app.container.querySelector('textarea[aria-label="Message research"]');
    await app.click(app.container.querySelector('[data-seq="1"] button[title="Reply to this message"]'));
    assert.match(text(app.container), /This reply takes the objective of the message it answers/);
    await app.type(box, "Agreed");
    await app.submit(box);
    assert.deepEqual(posts.at(-1), { content: "Agreed", reply_to_seq: 1 });

    await app.click(app.container.querySelector('[data-seq="1"] button[title="Reply to this message"]'));
    await app.click(app.button("Remove the objective"));
    assert.doesNotMatch(text(app.container), /takes the objective/);
    await app.type(box, "Unrelated");
    await app.submit(box);
    assert.deepEqual(posts.at(-1), { content: "Unrelated", reply_to_seq: 1, objective_id: null });
  });
});

test("the chat opened from an objective mentions it in the composer and posts linked to it", async () => {
  const posts: JsonValue[] = [];
  await withGuildPages("/guilds/guild_1?objective=o2", chatPages, chatServer(posts), async (app) => {
    const box = () => app.container.querySelector('textarea[aria-label="Message research"]');
    assert.equal(Reflect.get(Object(box()), "value"), "#Old work ");
    assert.match(text(app.container), /About the objective/);
    await app.type(box(), "#Old work is it live?");
    await app.submit(box());
    assert.deepEqual(posts, [{ content: "#Old work is it live?", objective_id: "o2" }]);
    assert.equal(app.address(), "/guilds/guild_1");
  });
});

test("the request pinned above the chat and its card in the Inbox name the objective of the question", async () => {
  await withGuildPages("/guilds/guild_1", chatPages, chatServer([]), async (app) => {
    const pin = app.container.querySelector('[aria-label="Requests awaiting your answer"]');
    assert.equal(text(pin?.querySelector('a[href="/guilds/guild_1/objectives/o1"]')), "Ship the export");
  });
  const cards = async (): Promise<TestPage[]> => {
    const { createElement } = await import("react");
    const { RequestCard } = await import("../../requests/RequestCard");
    return [
      {
        path: "/",
        component: () =>
          createElement(
            "div",
            null,
            createElement(RequestCard, { request: awaited, operators: [] }),
            createElement(RequestCard, { request: inboxRequest("r2"), operators: [] }),
          ),
      },
      { path: "objectives/$objectiveId" },
    ];
  };
  await withGuildPages("/guilds/guild_1", cards, guildReads, async (app) => {
    const [linked, plain] = [...app.container.querySelectorAll("article")];
    assert.equal(text(linked?.querySelector('a[href="/guilds/guild_1/objectives/o1"]')), "Ship the export");
    assert.equal(plain?.querySelector('a[href*="/objectives/"]'), null);
  });
});

test("a run's transcript names the objectives the run is linked to, and a run linked to none names nothing", async () => {
  const runs = async (): Promise<TestPage[]> => {
    const { createElement } = await import("react");
    const { RunObjectives } = await import("../../agent/chat/RunObjectives");
    return [
      {
        path: "/",
        component: () =>
          createElement(
            "div",
            null,
            createElement(RunObjectives, { runId: "run_1" }),
            createElement(RunObjectives, { runId: "run_2" }),
          ),
      },
      { path: "objectives/$objectiveId" },
    ];
  };
  const answer = (request: SentRequest): TestReply | undefined => {
    if (request.path === "/api/runs/run_1/objectives") {
      return [
        { id: "o1", guild_id: "guild_1", title: "Ship the export", state: "open" },
        { id: "o2", guild_id: "guild_1", title: "Old work", state: "done" },
      ];
    }
    return request.path === "/api/runs/run_2/objectives" ? [] : undefined;
  };
  await withGuildPages("/guilds/guild_1", runs, answer, async (app) => {
    const groups = [...app.container.querySelectorAll('[aria-label="Objectives of this run"]')];
    assert.equal(groups.length, 1);
    assert.deepEqual(hrefs(app.container, "Ship the export"), ["/guilds/guild_1/objectives/o1"]);
    assert.deepEqual(hrefs(app.container, "Old work"), ["/guilds/guild_1/objectives/o2"]);
  });
});

test("the guild picker filters by access and inserts multiple shared files without uploading them", async () => {
  const posts: JsonValue[] = [];
  const chat = chatServer(posts);
  const item = (name: string, mode: string) => ({
    name, id: name, description: "Working copy", mime: "application/pdf", updated_at: "2026-03-01",
    display_path: "org/o1/files/" + name, viewer_mode: mode,
  });
  const server = (request: SentRequest) => request.path === "/api/guilds/guild_1/files"
    ? { own: [item("draft.pdf", "all_read"), item("hidden.pdf", "none")], shared: [item("final copy.pdf", "all_write")] }
    : chat(request);
  await withGuildPages("/guilds/guild_1", chatPages, server, async (app) => {
    const box = app.container.querySelector('textarea[aria-label="Message research"]');
    const options = () => [...app.document.querySelectorAll('[aria-label="Files"] [role="option"]')];
    await app.type(box, "Read +");
    assert.equal(options().length, 2);
    await app.type(box, "Read +drft");
    await app.click(options()[0]);
    assert.equal(Reflect.get(Object(box), "value"), "Read [[draft.pdf]] ");
    await app.type(box, "Read [[draft.pdf]] and +fnl");
    await app.click(options()[0]);
    await app.submit(box);
    assert.deepEqual(posts, [{ content: "Read [[org/o1/files/draft.pdf]] and [[org/o1/files/final copy.pdf]]" }]);
    assert.ok(!app.sent.some((request) => request.path === "/api/org/files"));
  });
});

/** Sidebar navigation, mounted with the same guild queries and destination routes as the workspace. */
async function sidebarPages(): Promise<TestPage[]> {
  const { createElement, Fragment } = await import("react");
  const { SidebarObjectives } = await import("../../shell/SidebarObjectives");
  const { SidebarAgents } = await import("../../shell/SidebarAgents");
  return [
    {
      path: "/",
      component: () =>
        createElement(
          Fragment,
          null,
          createElement(SidebarAgents, {
            guild,
            agents,
            agentId: undefined,
            disablingIssues: new Map(),
            brokenEmbeds: new Map(),
            onAddAgent: () => {},
          }),
          createElement(SidebarObjectives, { guildId: guild.id }),
        ),
    },
    { path: "objectives" },
    { path: "objectives/$objectiveId" },
    { path: "agents/$agentId" },
  ];
}

test("sidebar counts active objectives once per indicator and links the work behind them", async () => {
  const answer = (request: SentRequest) => {
    if (request.path.endsWith("/objectives?state=active")) {
      return {
        objectives: [
          objective("o1", {
            state: "blocked",
            waiting_on: { kind: "request", request_id: awaited.id },
          }),
          objective("o2", { state: "in_review" }),
          objective("o3", { state: "blocked", waiting_on: { kind: "other", text: "Delivery" } }),
          objective("o4"),
          objective("o5"),
        ],
        next_before: null,
        active_count: 5,
      };
    }
    if (request.path.endsWith("/requests")) {
      return [
        awaited,
        inboxRequest("r2", { objective_id: "o1" }),
        inboxRequest("r3", { objective_id: "o4" }),
        inboxRequest("r4", { objective_id: "o5", state: "answered" }),
      ];
    }
    return guildReads(request);
  };
  await withGuildPages("/guilds/guild_1", sidebarPages, answer, async (app) => {
    assert.equal(app.document.querySelector("a"), null);
    const trigger = app.button("Objectives · 5 active, 2 blocked, 3 waiting for input");
    assert.ok(trigger);
    for (const [label, tone, count] of [
      ["active", "positive", "5"],
      ["blocked", "alert", "2"],
      ["waiting for input", "warning", "3"],
    ]) {
      const chip: Element | null = trigger.querySelector(`[title="${label}"]`);
      assert.equal(text(chip), count);
      assert.ok(chip?.classList.contains("rounded-full"));
      assert.ok(chip?.classList.contains(`bg-${tone}`));
    }
    await app.click(trigger);
    const panel = app.document.querySelector('[role="dialog"]');
    assert.equal(panel?.querySelectorAll('[aria-label="Waiting for input"]').length, 3);
    const link = panel?.querySelector('a[href="/guilds/guild_1/objectives/o1"]');
    assert.match(text(link), /Waiting on Ada's answer to scout/);
    await app.click(link);
    assert.equal(app.address(), "/guilds/guild_1/objectives/o1");
  });
});

test("sidebar keeps the full active count and marks partial breakdowns", async () => {
  const answer = (request: SentRequest) =>
    request.path.endsWith("/objectives?state=active")
      ? {
          objectives: [objective("o1", { state: "in_review" })],
          next_before: "more",
          active_count: 10,
        }
      : guildReads(request);
  await withGuildPages("/guilds/guild_1", sidebarPages, answer, async (app) => {
    await app.click(app.button("Objectives · 10 active, 0+ blocked, 1+ waiting for input"));
    await app.click(app.button("All objectives"));
    assert.equal(app.address(), "/guilds/guild_1/objectives");
  });
});

test("sidebar opens an agent from the grouped roster", async () => {
  await withGuildPages("/guilds/guild_1", sidebarPages, chatServer([]), async (app) => {
    assert.equal(app.document.querySelector("a"), null);
    await app.click(app.button("research · 2 agents, 0 running"));
    assert.ok(app.button("Add agent"));
    await app.click(app.document.querySelector('a[href="/guilds/guild_1/agents/agent_2"]'));
    assert.equal(app.address(), "/guilds/guild_1/agents/agent_2");
  });
});
