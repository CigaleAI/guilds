import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GuildRow } from "./GuildRow";

const row = { name: "Research", agentCount: 2, maxAgents: 15 };

test("requests awaiting an answer show as a blue count and open issues as a red one", () => {
  const markup = renderToStaticMarkup(createElement(GuildRow, { ...row, requests: 3, issues: 140 }));
  assert.match(markup, /class="[^"]*bg-signal[^"]*" aria-label="3 requests awaiting an answer">3</);
  assert.match(markup, /class="[^"]*bg-alert[^"]*" aria-label="140 open issues">140</);
});

test("a zero count shows no badge", () => {
  const issuesOnly = renderToStaticMarkup(createElement(GuildRow, { ...row, requests: 0, issues: 1 }));
  assert.doesNotMatch(issuesOnly, /requests awaiting/);
  assert.match(issuesOnly, /1 open issues/);
  const none = renderToStaticMarkup(createElement(GuildRow, { ...row, requests: 0, issues: 0 }));
  assert.doesNotMatch(none, /aria-label="\d+ (requests awaiting an answer|open issues)"/);
});
