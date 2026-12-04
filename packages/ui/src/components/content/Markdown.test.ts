import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown, cachedMarkdownTree, type MarkdownProps } from "./Markdown";

test("the same source and handles reuse one parsed tree", () => {
  const source = "Hi @scout, see [the doc](https://example.com)";
  assert.equal(cachedMarkdownTree(source, "scout"), cachedMarkdownTree(source, "scout"));
  assert.notEqual(cachedMarkdownTree(source, "scout"), cachedMarkdownTree(source, ""));
  assert.notEqual(cachedMarkdownTree(source, "scout"), cachedMarkdownTree(`${source}!`, "scout"));
});

test("a cached source still takes the tone and handles of each render", () => {
  const source = "Ask @scout about [it](https://example.com)";
  const render = (props: Omit<MarkdownProps, "children">) =>
    renderToStaticMarkup(createElement(Markdown, props as MarkdownProps, source));
  const plain = render({});
  const tinted = render({ tone: "tinted" });
  assert.match(plain, /<a [^>]*class="[^"]*text-signal-t/);
  assert.match(tinted, /<a [^>]*class="[^"]*text-fg[ "]/);
  assert.doesNotMatch(tinted, /text-signal-t/);
  assert.notEqual(render({ mentions: ["scout"] }), plain);
  assert.equal(render({}), plain);
});
