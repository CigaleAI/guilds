import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryClient } from "@tanstack/react-query";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";
import type { Agent } from "../../api/types/agents";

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

const tasks: Record<string, string> = {
  a1: "Find leads.\nKeep them short.",
  a2: "Write the digest",
  a3: "  ",
  a5: "Fifth task",
  a6: "Sixth task",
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
    next_run_at: null,
    last_run_at: null,
    created_at: `2026-01-0${id.slice(1)}T00:00:00Z`,
    updated_at: "2026-01-01T00:00:00Z",
  };
}

const routines = [
  routine("r2", "a1", "Weekly digest!\nMore", "Send the digest."),
  routine("r1", "a1", "Check the inbox", "## Inbox\nRead new mail."),
];

type PromptsTab = {
  container: HTMLElement;
  client: QueryClient;
  readsInFlight: () => number;
  mostReadsInFlight: () => number;
  readsAnswered: () => number;
  answerReads: () => Promise<void>;
  settle: () => Promise<void>;
};

/** Mounts the Prompt tab of guild g1 over `roster`, with every Task read held until answered. */
async function withPromptsTab(
  cache: { staleTime: number; cachedTasks: boolean },
  check: (tab: PromptsTab) => Promise<void>,
) {
  const window = new Window({ url: "http://localhost/guilds/g1/state/prompts" });
  let inFlight = 0;
  let mostInFlight = 0;
  let answered = 0;
  const pending: (() => void)[] = [];
  const fetchTask = async (input: string | URL | Request) => {
    const id = /\/api\/agents\/([^/]+)\/notes\/task\.md$/.exec(String(input))?.[1];
    if (String(input).endsWith("/schedules")) {
      return new Response(JSON.stringify(routines), {
        headers: { "content-type": "application/json" },
      });
    }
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
    const content = tasks[id];
    return content === undefined
      ? new Response(JSON.stringify({ detail: "read failed" }), { status: 500 })
      : new Response(JSON.stringify({ path: "task.md", content }), {
          headers: { "content-type": "application/json" },
        });
  };
  const globals = {
    window,
    self: window,
    document: window.document,
    scrollTo: window.scrollTo.bind(window),
    // The folders and the dialog measure, observe, focus and dispatch their own events through these.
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
    fetch: fetchTask,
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
    const { GuildPromptsTab } = await import("./GuildPrompts");

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: cache.staleTime } },
    });
    queries = client;
    client.setQueryData(agentKeys.agents("g1"), roster);
    if (cache.cachedTasks) {
      for (const member of roster) {
        client.setQueryData(noteKeys.agentTask(member.id), {
          path: "task.md",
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
          path: "state/prompts",
          component: GuildPromptsTab,
        }),
        createRoute({ getParentRoute: () => guildRoute, path: "agents/$agentId/prompt" }),
      ]),
    ]);
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/guilds/g1/state/prompts"] }),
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
        createElement(QueryClientProvider, { client }, createElement(RouterProvider, { router })),
      );
    });
    await settle();
    await check({
      container,
      client,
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

/** Each folder's file rows, as their text. */
function fileRows(folder: Element): string[] {
  return [...folder.querySelectorAll("li > button")].map((row) => row.textContent ?? "");
}

test("the guild's Prompt tab shows one folder per agent in roster order, holding its Task and its routines' instructions as files, isolates a failed read, and reads at most four Tasks at once", async () => {
  await withPromptsTab({ staleTime: Infinity, cachedTasks: false }, async (tab) => {
    const { container, readsInFlight, mostReadsInFlight, readsAnswered, answerReads } = tab;
    assert.equal(readsInFlight(), 4, "the first four Tasks are read together");
    while (readsAnswered() < roster.length) await answerReads();
    assert.equal(mostReadsInFlight(), 4, "never more than four reads at once");

    const folders = [...container.querySelectorAll("section")];
    assert.deepEqual(
      folders.map((folder) => folder.querySelector('[role="img"]')?.getAttribute("aria-label")),
      roster.map((member) => member.name),
      "one folder per agent, in roster order, under its avatar",
    );
    assert.deepEqual(
      fileRows(folders[0]!),
      [
        "task.mdFind leads.",
        "check-the-inbox.mdInboxMondays at 09:00",
        "weekly-digest.mdSend the digest.Mondays at 09:00",
      ],
      "the Task, then the routines oldest first, each named from its description",
    );
    assert.deepEqual(fileRows(folders[1]!), ["task.mdWrite the digest"], "no routines, no folder");
    assert.deepEqual(fileRows(folders[2]!), ["task.mdEmpty"]);
    assert.deepEqual(fileRows(folders[3]!), ["task.mdCouldn't load this Task"]);
    assert.deepEqual(fileRows(folders[4]!), ["task.mdFifth task"], "a failed read stops no other");
  });
});

test("opening a routine's file edits its instruction in a modal, and collapsing a folder hides its files", async () => {
  await withPromptsTab({ staleTime: Infinity, cachedTasks: true }, async (tab) => {
    const { container, settle } = tab;
    const { act } = await import("react");
    const folder = container.querySelector("section")!;
    const file = folder.querySelector<HTMLButtonElement>('button[aria-label^="Edit scout\'s routine: Check"]');
    assert.ok(file, "the routine's file row");
    await act(async () => file.click());
    await settle();
    const dialog = document.querySelector('[role="dialog"]');
    assert.match(dialog?.textContent ?? "", /scout \/ routines \/ check-the-inbox\.md/);
    assert.equal(
      dialog?.querySelector<HTMLTextAreaElement>('textarea[aria-label="Instruction"]')?.value,
      "## Inbox\nRead new mail.",
      "the instruction opens ready to edit",
    );

    await act(async () => dialog?.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.click());
    await settle();
    assert.equal(document.querySelector('[role="dialog"]'), null, "unedited, it closes at once");

    await act(async () => folder.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click());
    await settle();
    assert.deepEqual(fileRows(folder), []);
  });
});

test("the guild's Prompt tab refreshes stale cached Tasks, on return and on focus, at most four at once", async () => {
  await withPromptsTab({ staleTime: 0, cachedTasks: true }, async (tab) => {
    const { container, readsInFlight, mostReadsInFlight, readsAnswered, answerReads, settle } = tab;
    const shownTasks = () =>
      [...container.querySelectorAll("section")].map((folder) => fileRows(folder)[0]);
    assert.equal(readsInFlight(), 4, "four of the six stale Tasks refresh first");
    assert.deepEqual(
      shownTasks(),
      roster.map((member) => `task.mdcached ${member.name}`),
      "cached Tasks stay shown while they refresh",
    );
    while (readsAnswered() < roster.length) await answerReads();
    assert.equal(mostReadsInFlight(), 4, "never more than four refreshes at once");
    assert.equal(shownTasks()[0], "task.mdFind leads.");

    const { act } = await import("react");
    const { focusManager } = await import("@tanstack/react-query");
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle();
    assert.equal(readsInFlight(), 4, "a focus refresh also reads four Tasks first");
    while (readsAnswered() < 2 * roster.length) await answerReads();
    assert.equal(mostReadsInFlight(), 4, "never more than four focus refreshes at once");
  });
});
