import assert from "node:assert/strict";
import { test } from "node:test";
import { embedKind, linkMarkup, linkedFilePath, remarkEmbeds } from "./embeds";
import type { MdNode } from "./textNodes";

function paragraph(value: string): MdNode {
  return { type: "root", children: [{ type: "paragraph", children: [{ type: "text", value }] }] };
}

test("link_markup_embeds_or_references_a_path", () => {
  assert.equal(linkMarkup("org/o/rules.md", "embed"), "![[org/o/rules.md]]");
  assert.equal(linkMarkup("org/o/rules.md", "reference"), "[[org/o/rules.md]]");
});

test("embeds_and_references_become_separate_chips", () => {
  const tree = paragraph("Follow ![[org/o/a.md]] and read [[org/o/b.md]] when needed.");
  remarkEmbeds()(tree);
  const nodes = tree.children?.[0]?.children ?? [];
  assert.deepEqual(
    nodes.map((node) => node.type),
    ["text", "embed", "text", "reference", "text"],
  );
  assert.deepEqual(nodes[1]?.data?.hProperties, { dataEmbed: "org/o/a.md" });
  assert.deepEqual(nodes[3]?.data?.hProperties, { dataReference: "org/o/b.md" });
});

test("an_embed_is_not_also_read_as_a_reference", () => {
  const tree = paragraph("![[org/o/a.md]]");
  remarkEmbeds()(tree);
  assert.deepEqual(
    tree.children?.[0]?.children?.map((node) => node.type),
    ["embed"],
  );
});

test("a_display_path_names_a_note_a_table_or_a_shared_file", () => {
  assert.equal(embedKind("org/o/rules.md"), "note");
  assert.equal(embedKind("org/o/collections/leads"), "table");
  assert.equal(embedKind("org/o/files/clip.mp4"), "file");
  assert.equal(embedKind("/home/a_1/files/clip.mp4"), "note");
});

test("a_link_destination_names_a_shared_file_by_its_display_path", () => {
  assert.equal(linkedFilePath("org/o/files/clip%20one.mp4"), "org/o/files/clip one.mp4");
  assert.equal(linkedFilePath("/home/a_1/videos/clip.mp4"), null);
  assert.equal(linkedFilePath("org/o/files/%E0%A4%A"), null);
});
