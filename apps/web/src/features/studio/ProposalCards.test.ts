import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StudioSession } from "../../api/types/studio";
import { parseStudioWidget } from "../../api/wire";
import { proposalsOf } from "./pendingModel";
import { StudioContext, type StudioView } from "./StudioContext";

/** The words on the buttons of the card an edit of kind `kind` shows while it waits. */
async function waitingCardButtons(kind: string): Promise<string[]> {
  // tsx compiles the UI kit's components outside this app's tsconfig, with the classic JSX
  // transform, so they reach React as a global.
  Object.defineProperty(globalThis, "React", { value: React, configurable: true });
  try {
    const { ProposalCard } = await import("./ProposalCards");
    const widget = parseStudioWidget(
      JSON.stringify({ widget: "studio_edit_request", edit: { kind } }),
    );
    assert.ok(widget);
    const [proposal] = proposalsOf([{ seq: 4, widget, metadata: {} }], [], [], null);
    assert.ok(proposal);
    const view = {
      session: { id: "stu_1" } as StudioSession,
      approvals: { live: true, busy: false },
    } as StudioView;
    const card = React.createElement(ProposalCard, { proposal, actionable: true });
    const page = renderToStaticMarkup(
      React.createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        React.createElement(StudioContext.Provider, { value: view }, card),
      ),
    );
    return [...page.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((button) => button[1] ?? "");
  } finally {
    Reflect.deleteProperty(globalThis, "React");
  }
}

test("a card of a known kind offers Apply and Decline", async () => {
  assert.deepEqual(await waitingCardButtons("guild"), ["Apply edit", "Decline"]);
});

test("a card of an unknown kind offers Decline alone", async () => {
  assert.deepEqual(await waitingCardButtons("future"), ["Decline"]);
});
