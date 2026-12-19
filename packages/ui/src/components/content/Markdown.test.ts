import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  Markdown,
  cachedMarkdownTree,
  hasCachedMarkdownTree,
  type MarkdownProps,
} from "./Markdown";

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

const renderMarkdown = (source: string, props: Omit<MarkdownProps, "children">) =>
  renderToStaticMarkup(createElement(Markdown, props as MarkdownProps, source));

test("only a cached render retains its parsed tree", () => {
  const stored = "A stored **message** for @scout";
  const streaming = "A streaming transcript **chunk**";
  renderMarkdown(stored, { mentions: ["scout"], cached: true });
  renderMarkdown(streaming, {});
  assert.ok(hasCachedMarkdownTree(stored, "scout"));
  assert.ok(!hasCachedMarkdownTree(streaming, ""));
});

test("an oversized cached source still renders but is not retained", () => {
  const huge = `**big** ${"word ".repeat(20_000)}`;
  const html = renderMarkdown(huge, { cached: true });
  assert.match(html, /<strong[^>]*>big<\/strong>/);
  assert.equal(html, renderMarkdown(huge, {}));
  assert.ok(!hasCachedMarkdownTree(huge, ""));
});

test("retained source size stays within budget", () => {
  const first = `first ${"a".repeat(40_000)}`;
  renderMarkdown(first, { cached: true });
  for (let i = 0; i < 60; i += 1) renderMarkdown(`${i} ${"b".repeat(40_000)}`, { cached: true });
  assert.ok(!hasCachedMarkdownTree(first, ""));
  assert.ok(hasCachedMarkdownTree(`59 ${"b".repeat(40_000)}`, ""));
});

test("a link opens only where its destination is a place", () => {
  assert.match(renderMarkdown("[doc](https://example.com/a)", {}), /<a [^>]*href="https:\/\/example\.com\/a"/);
  assert.match(renderMarkdown("[mail](mailto:a@example.com)", {}), /<a [^>]*href="mailto:a@example\.com"/);
  for (const source of [
    "[the video](/home/a_1/videos/v.mp4)",
    "[the video](videos/v.mp4)",
    "[the video](sandbox:/home/a_1/videos/v.mp4)",
    "[the video]()",
  ]) {
    const html = renderMarkdown(source, {});
    assert.doesNotMatch(html, /<a /, source);
    assert.match(html, />the video<\/span>/, source);
  }
});

test("a link or a reference to a shared file is a download button when files open", () => {
  const source = "[the video](org/o_1/files/clip%20one.mp4) and [[org/o_1/files/b.pdf]] and [[org/o_1/rules.md]]";
  const open = renderMarkdown(source, { onOpenFile: () => {} });
  assert.match(open, /<button [^>]*title="Download org\/o_1\/files\/clip one\.mp4"[^>]*>the video<\/button>/);
  assert.match(open, /<button [^>]*title="Shared file: org\/o_1\/files\/b\.pdf"/);
  assert.equal(open.match(/<button /g)?.length, 2);
  const closed = renderMarkdown(source, {});
  assert.doesNotMatch(closed, /<button |<a /);
});

test("an image whose source is not a web address shows as its description", () => {
  assert.match(renderMarkdown("![a cat](https://example.com/cat.png)", {}), /<img [^>]*src="https:\/\/example\.com\/cat\.png"/);
  const html = renderMarkdown("![a cat](/home/a_1/images/cat.png)", {});
  assert.doesNotMatch(html, /<img /);
  assert.match(html, />a cat<\/span>/);
});
