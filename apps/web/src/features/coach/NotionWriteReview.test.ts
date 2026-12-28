import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";
import type { NotionWriteProposal } from "../../api/types/notionWrites";

const LONG_CONTENT = `${"A line of the plan.\n".repeat(400)}THE LAST LINE`;

const pending: NotionWriteProposal = {
  widget: "notion_write_proposal",
  version: 2,
  await_operator: true,
  surface: "studio",
  session_id: "stu_1",
  seq: 4,
  connection: {
    id: "conn_1",
    server: { id: "mcp_notion", slug: "notion", display_name: "Notion" },
    owner_scope: "org",
    account_hint: "Acme workspace",
    status: "connected",
  },
  write: {
    operation: "create_page",
    target_id: "11111111-2222-3333-4444-555555555555",
    title: "Launch plan",
    content: LONG_CONTENT,
  },
  reason: "The operator asked for it.",
  state: "pending",
  decided_at: null,
  outcome: null,
};

test("a proposed write is shown whole, warned about, and allowed once or declined", async () => {
  const window = new Window({ url: "http://localhost/" });
  const globals = {
    window,
    self: window,
    document: window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  try {
    const React = await import("react");
    const { act, createElement } = React;
    const { createRoot } = await import("react-dom/client");
    Object.defineProperty(globalThis, "React", { value: React, configurable: true });
    const { NotionWriteReview } = await import("./NotionWriteReview");
    const container = document.createElement("div");
    const root = createRoot(container);
    const answers: boolean[] = [];
    const show = (proposal: NotionWriteProposal) =>
      act(async () =>
        root.render(
          createElement(NotionWriteReview, {
            proposal,
            actionable: true,
            disabled: false,
            onAnswer: (allow: boolean) => answers.push(allow),
          }),
        ),
      );
    const text = () => container.textContent ?? "";

    await show(pending);
    for (const shown of [
      "Notion · Acme workspace",
      "Create a page",
      "11111111-2222-3333-4444-555555555555",
      "Launch plan",
      "The operator asked for it.",
      "THE LAST LINE",
      "Allow once writes to Notion immediately, outside Guilds, even if you discard this Studio session.",
    ]) {
      assert.ok(text().includes(shown), shown);
    }
    assert.equal(
      container.querySelector('[role="region"]')?.getAttribute("aria-label"),
      "Proposed content",
    );
    for (const button of container.querySelectorAll("button")) {
      await act(async () => button.click());
    }
    assert.deepEqual(answers, [true, false]);

    await show({
      ...pending,
      state: "uncertain",
      outcome: { message: "Check Notion.", page_id: null, page_url: null, evidence: null },
    });
    assert.equal(container.querySelectorAll("button").length, 0);
    assert.match(container.querySelector('[role="status"]')?.textContent ?? "", /check Notion/);

    const nothingWritten = "Access unavailable. Nothing was written.";
    await show({
      ...pending,
      state: "expired",
      outcome: { message: nothingWritten, page_id: null, page_url: null, evidence: null },
    });
    assert.equal(container.querySelectorAll("button").length, 0);
    const end = container.querySelector('[role="status"]')?.textContent ?? "";
    assert.ok(end.includes("Expired") && end.includes(nothingWritten), end);
    await act(async () => root.unmount());
  } finally {
    for (const name of [...Object.keys(globals), "React"]) Reflect.deleteProperty(globalThis, name);
    await window.happyDOM.close();
  }
});
