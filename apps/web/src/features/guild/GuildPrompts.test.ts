import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryClient } from "@tanstack/react-query";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";
import type { Identity } from "../../api/identity";
import type { Agent } from "../../api/types/agents";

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
    max_file_mib: 30, tool_result_max_bytes: 65536,
    role: "owner",
  },
  orgs: [],
};

const linked = {
  id: "n1",
  key: "plan.md",
  display_path: "org/o1/plan.md",
  title: "Plan",
  kind: "note",
  content: "![[org/o1/collections/leads]]",
  viewer_mode: "read",
  home: null,
  version: 1,
};

function agent(id: string, name: string): Agent {
  return {
    id,
    guild_id: "g1",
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

const roster = [
  agent("a1", "scout"),
  agent("a2", "writer"),
  agent("a3", "blank"),
  agent("a4", "broken"),
  agent("a5", "fifth"),
  agent("a6", "sixth"),
];

const prompts: Record<string, string> = {
  a1: "Find leads.\nKeep them short. ![[org/o1/plan.md]]",
  a2: "Write the digest",
  a3: "  ",
  a5: "Fifth prompt",
  a6: "Sixth prompt",
};

function routine(id: string, agentId: string, description: string, instruction: string) {
  return {
    id,
    agent_id: agentId,
    agent: { id: agentId, name: "scout", avatar_shape: "", avatar_color: "#1fafd1" },
    cron: "0 9 * * 1",
    window: null,
    label: "Mondays at 09:00",
    description,
    instruction,
    instruction_hash: "h",
    paused: false,
    instance_id: null,
    instance_ordinal: null,
    paused_reason: null,
    paused_instance_id: null,
    next_run_at: null,
    last_run_at: null,
    created_at: `2026-01-0${id.slice(1)}T00:00:00Z`,
    updated_at: "2026-01-01T00:00:00Z",
  };
}

const routines = [
  {
    ...routine("r2", "a1", "Weekly digest!\nMore", "Send the digest. [[org/o1/plan.md]]"),
    paused: true,
  },
  {
    ...routine("r1", "a1", "Check the inbox", "## Inbox\nRead new mail."),
    guild_routines_enabled: false,
  },
];

type PromptsTab = {
  container: HTMLElement;
  client: QueryClient;
  triggers: string[];
  readsInFlight: () => number;
  mostReadsInFlight: () => number;
  readsAnswered: () => number;
  answerReads: () => Promise<void>;
  settle: () => Promise<void>;
};

/** Mounts the prompt map of guild g1 over `roster`, with every Prompt read held until answered. */
async function withPromptsTab(
  cache: { staleTime: number; cachedPrompts: boolean },
  check: (tab: PromptsTab) => Promise<void>,
) {
  const window = new Window({ url: "http://localhost/guilds/g1/prompts" });
  let inFlight = 0;
  let mostInFlight = 0;
  let answered = 0;
  const pending: (() => void)[] = [];
  const triggers: string[] = [];
  const fetchPrompt = async (input: string | URL | Request, options?: RequestInit) => {
    if (String(input).endsWith("/trigger")) {
      triggers.push(`${options?.method} ${input}`);
      return Response.json({ run_id: "run1" }, { status: 201 });
    }
    if (String(input).endsWith("/embed-status")) return Response.json({ agents: [] });
    if (String(input).endsWith("/org/notes/plan.md"))
      return Response.json({ ...linked, path: linked.key });
    const id = /\/api\/agents\/([^/]+)\/notes\/prompt\.md$/.exec(String(input))?.[1];
    if (String(input).endsWith("/schedules")) {
      return new Response(JSON.stringify(routines), {
        headers: { "content-type": "application/json" },
      });
    }
    if (String(input).includes("/embeddable-notes")) {
      const list = String(input).includes("agent_id=") ? { own: [linked], shared: [] } : [linked];
      return Response.json(list);
    }
    if (String(input).endsWith("/collections"))
      return Response.json([{ name: "leads", purpose: "Contacts", columns: [] }]);
    if (id === undefined) {
      return new Response(JSON.stringify(roster), {
        headers: { "content-type": "application/json" },
      });
    }
    inFlight += 1;
    mostInFlight = Math.max(mostInFlight, inFlight);
    await new Promise<void>((resolve) => pending.push(resolve));
    inFlight -= 1;
    answered += 1;
    const content = prompts[id];
    return content === undefined
      ? new Response(JSON.stringify({ detail: "read failed" }), { status: 500 })
      : new Response(JSON.stringify({ path: "prompt.md", content }), {
          headers: { "content-type": "application/json" },
        });
  };
  const globals = {
    window,
    self: window,
    document: window.document,
    scrollTo: window.scrollTo.bind(window),
    // The map and the dialog measure, observe, focus and dispatch their own events through these.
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
    DocumentFragment: window.DocumentFragment,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    FocusEvent: window.FocusEvent,
    KeyboardEvent: window.KeyboardEvent,
    PointerEvent: window.PointerEvent,
    fetch: fetchPrompt,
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
    const { agentKeys } = await import("../../api/queries/agents");
    const { noteKeys } = await import("../../api/queries/notes");
    const { IdentityContext } = await import("../../app/identity");
    const { TooltipProvider } = await import("@guildsrun/ui");
    const { GuildPromptsTab } = await import("./GuildPrompts");

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: cache.staleTime },
        mutations: { gcTime: Infinity },
      },
    });
    queries = client;
    client.setQueryData(agentKeys.agents("g1"), roster);
    if (cache.cachedPrompts) {
      for (const member of roster) {
        client.setQueryData(noteKeys.agentPrompt(member.id), {
          path: "prompt.md",
          content: `cached ${member.name}`,
        });
      }
    }
    const rootRoute = createRootRoute();
    const guildRoute = createRoute({ getParentRoute: () => rootRoute, path: "guilds/$guildId" });
    const routeTree = rootRoute.addChildren([
      guildRoute.addChildren([
        createRoute({
          getParentRoute: () => guildRoute,
          path: "prompts",
          component: GuildPromptsTab,
        }),
        createRoute({ getParentRoute: () => guildRoute, path: "agents/$agentId/prompt" }),
      ]),
    ]);
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/guilds/g1/prompts"] }),
    });
    const container = document.createElement("div");
    const mounted = createRoot(container);
    root = mounted;
    const settle = () =>
      act(async () => {
        for (let turn = 0; turn < 5; turn += 1) await new Promise((r) => setTimeout(r, 0));
      });
    const answerReads = async () => {
      for (const resolve of pending.splice(0)) resolve();
      await settle();
    };

    await act(async () => {
      await router.load();
      mounted.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            IdentityContext.Provider,
            { value: identity },
            createElement(TooltipProvider, null, createElement(RouterProvider, { router })),
          ),
        ),
      );
    });
    await settle();
    await check({
      container,
      client,
      triggers,
      readsInFlight: () => inFlight,
      mostReadsInFlight: () => mostInFlight,
      readsAnswered: () => answered,
      answerReads,
      settle,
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

function promptLabels(container: Element) {
  return [...container.querySelectorAll('button[aria-label$=" Prompt"]')].map(
    (node) => node.lastElementChild?.textContent,
  );
}

test("the map shows Prompts in roster order, isolates failed reads and shares link targets across prompts", async () => {
  await withPromptsTab({ staleTime: Infinity, cachedPrompts: false }, async (tab) => {
    const { container, readsInFlight, mostReadsInFlight, readsAnswered, answerReads } = tab;
    assert.equal(readsInFlight(), 4, "the first four Prompts are read together");
    while (readsAnswered() < roster.length) await answerReads();
    assert.equal(mostReadsInFlight(), 4, "never more than four reads at once");

    assert.deepEqual(promptLabels(container), [
      "Find leads.",
      "Write the digest",
      "Empty prompt",
      "Couldn't load this Prompt",
      "Fifth prompt",
      "Sixth prompt",
    ]);
    assert.deepEqual(
      [...container.querySelectorAll('[role="img"]')].map((el) => el.getAttribute("aria-label")),
      roster.map((member) => member.name),
    );
    assert.deepEqual(
      [...container.querySelectorAll('button[aria-label*="routine:"]')].map((el) => el.textContent),
      ["Check the inboxOn hold", "Weekly digest!Paused"],
    );
    assert.equal(container.querySelectorAll('[aria-label="Edit note plan.md"]').length, 1);
    assert.ok(container.querySelector('[aria-label="Preview table leads"]'));
    assert.equal(container.querySelectorAll("path[marker-end]").length, 5);
    assert.equal(container.querySelectorAll("path[stroke-dasharray]").length, 1);
  });
});

test("manual triggers work from the map during a guild hold, with individually paused routines disabled", async () => {
  await withPromptsTab(
    { staleTime: Infinity, cachedPrompts: true },
    async ({ container, triggers, settle }) => {
      const { act } = await import("react");
      const start = container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Trigger now: Check the inbox"]',
      )!;
      const paused = container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Trigger now: Weekly digest"]',
      )!;
      assert.equal(start.disabled, false);
      assert.equal(paused.disabled, true);
      await act(async () => {
        start.click();
        start.click();
      });
      await settle();
      assert.deepEqual(triggers, ["POST /api/agents/a1/schedules/r1/trigger"]);
      assert.equal(document.querySelector('[role="dialog"]'), null);
    },
  );
});

test("Prompts and shared notes reopen in Preview after switching to Edit", async () => {
  await withPromptsTab(
    { staleTime: Infinity, cachedPrompts: true },
    async ({ container, settle }) => {
      const { act } = await import("react");
      for (const selector of [
        'button[aria-label$=" Prompt"]',
        'button[aria-label="Edit note plan.md"]',
      ]) {
        const icon = container.querySelector<HTMLButtonElement>(selector)!;
        for (let i = 0; i < 2; i++) {
          await act(async () => icon.click());
          await settle();
          const dialog = document.querySelector('[role="dialog"]')!;
          assert.equal(dialog.querySelector("textarea"), null);
          const edit = [...dialog.querySelectorAll("button")].find(
            (b) => b.textContent === "Edit",
          )!;
          await act(async () => edit.click());
          assert.ok(dialog.querySelector("textarea"));
          await act(async () =>
            dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click(),
          );
          await settle();
        }
      }
    },
  );
});

test("a routine opens in Preview, can run its saved instruction and offers the agent's notes and tables", async () => {
  await withPromptsTab({ staleTime: Infinity, cachedPrompts: true }, async (tab) => {
    const { container, settle } = tab;
    const { act } = await import("react");
    const file = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Edit scout\'s routine: Check"]',
    );
    assert.ok(file, "the routine icon");
    await act(async () => file.click());
    await settle();
    const dialog = document.querySelector('[role="dialog"]');
    assert.match(dialog?.textContent ?? "", /scout \/ Check the inbox/);
    assert.equal(dialog?.querySelector("textarea"), null);
    assert.match(dialog?.textContent ?? "", /Read new mail/);
    const controls = [...dialog!.querySelectorAll<HTMLButtonElement>("button")];
    const trigger = controls.find((b) => b.textContent === "Trigger now")!;
    await act(async () => trigger.click());
    await settle();
    assert.deepEqual(tab.triggers, ["POST /api/agents/a1/schedules/r1/trigger"]);
    await act(async () => controls.find((b) => b.textContent === "Edit")!.click());
    assert.equal(
      dialog?.querySelector<HTMLTextAreaElement>('textarea[aria-label="Instruction"]')?.value,
      "## Inbox\nRead new mail.",
      "Edit shows the instruction source",
    );

    const buttons = [...dialog!.querySelectorAll<HTMLButtonElement>("button")];
    assert.ok(buttons.some((b) => b.textContent === "Table"));
    assert.ok(buttons.some((b) => b.textContent === "Column"));
    await act(async () => buttons.find((b) => b.textContent === "Note")!.click());
    await settle();
    const picker = document.querySelectorAll('[role="dialog"]')[1];
    assert.match(picker?.textContent ?? "", /Insert a note/);
    const choice = [...picker!.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("plan.md"),
    );
    assert.ok(choice);
    await act(async () => choice.click());
    await settle();
    const insert = [...picker!.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.startsWith("Insert"),
    );
    assert.ok(insert);
    await act(async () => insert.click());
    await settle();
    assert.match(
      dialog!.querySelector<HTMLTextAreaElement>("textarea")!.value,
      /!\[\[org\/o1\/plan.md\]\]/,
    );
    assert.equal(trigger.disabled, true, "unsaved edits must not run a stale instruction");
    await act(async () =>
      dialog?.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.click(),
    );
    await settle();
    assert.match(document.body.textContent ?? "", /Close without saving/);
  });
});

test("the prompt map refreshes stale cached Prompts, on return and on focus, at most four at once", async () => {
  await withPromptsTab({ staleTime: 0, cachedPrompts: true }, async (tab) => {
    const { container, readsInFlight, mostReadsInFlight, readsAnswered, answerReads, settle } = tab;
    const shownPrompts = () => promptLabels(container);
    assert.equal(readsInFlight(), 4, "four of the six stale Prompts refresh first");
    assert.deepEqual(
      shownPrompts(),
      roster.map((member) => `cached ${member.name}`),
      "cached Prompts stay shown while they refresh",
    );
    while (readsAnswered() < roster.length) await answerReads();
    assert.equal(mostReadsInFlight(), 4, "never more than four refreshes at once");
    assert.equal(shownPrompts()[0], "Find leads.");

    const { act } = await import("react");
    const { focusManager } = await import("@tanstack/react-query");
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle();
    assert.equal(readsInFlight(), 4, "a focus refresh also reads four Prompts first");
    while (readsAnswered() < 2 * roster.length) await answerReads();
    assert.equal(mostReadsInFlight(), 4, "never more than four focus refreshes at once");
  });
});

test("the map traces cyclic note links once, keeps missing targets and recognises table columns", async () => {
  const { promptMap, edgePath } = await import("./promptMap");
  const shared = {
    ...linked,
    kind: "note" as const,
    updated_at: "",
    author: null,
    content: "[[org/o1/guide.md]]",
  };
  const guide = {
    ...shared,
    key: "guide.md",
    display_path: "org/o1/guide.md",
    content: "See org/o1/plan.md.",
  };
  const map = promptMap({
    agents: [roster[0]!],
    prompts: [
      {
        data: {
          path: "prompt.md",
          content:
            "[[org/o1/plan.md]] ![[org/o1/plan.md]] ![[org/o1/gone.md]] [[org/o1/files/archive.zip]]",
        },
        error: null,
      },
    ],
    routines: [routine("r3", "a1", "Review", "Use `leads.status`")],
    orgId: "o1",
    notes: { kind: "list", notes: [shared, guide] },
    collections: [
      {
        id: "c",
        name: "leads",
        display_path: "org/o1/collections/leads",
        purpose: "Lead list",
        columns: [
          { name: "status", type: "text", description: "Status", required: false, unique: false },
        ],
        scope: "org",
        guild: null,
        created_at: "",
        updated_at: "",
      },
    ],
  });
  assert.equal(map.nodes.length, 6);
  assert.deepEqual(
    map.nodes.filter((node) => node.warning).map((node) => node.name),
    ["gone.md"],
  );
  assert.deepEqual(
    map.edges.map(({ from, to, kind }) => [from.name, to.name, kind]),
    [
      ["scout", "Review", "routine"],
      ["scout", "plan.md", "embed"],
      ["scout", "gone.md", "embed"],
      ["Review", "leads", "reference"],
      ["plan.md", "guide.md", "reference"],
      ["guide.md", "plan.md", "reference"],
    ],
  );
  assert.equal(new Set(map.nodes.map((node) => [node.x, node.y].join(","))).size, map.nodes.length);
  for (const edge of map.edges) assert.doesNotMatch(edgePath(edge), /NaN|undefined/);
});
