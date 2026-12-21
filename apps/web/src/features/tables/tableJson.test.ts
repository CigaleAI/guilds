import assert from "node:assert/strict";
import { test } from "node:test";
import type { Column, ColumnInput } from "../../api/types/tables";
import { columnsJson, parseTableJson, tableJson } from "./tableJson";

function column(name: string, type: Column["type"], extra: Partial<ColumnInput> = {}): ColumnInput {
  return {
    name,
    type,
    description: `${name} of the lead`,
    required: false,
    unique: false,
    ...extra,
  };
}

/** The error of a text that is not a table definition. */
function errorOf(text: string, saved: readonly Column[] = []): string {
  const parsed = parseTableJson(text, saved);
  assert.ok("error" in parsed, "the text is refused");
  return parsed.error;
}

test("a table's JSON reads back as the same definition", () => {
  const table = {
    name: "leads",
    purpose: "People to contact",
    columns: [
      column("email", "text", { required: true, unique: true }),
      column("status", "text", { values: ["new", "won"] }),
      column("tags", "array"),
    ],
  };
  assert.deepEqual(parseTableJson(tableJson(table)), table);
});

test("a column's JSON leaves out an empty values list and a rename_from that is its own name", () => {
  const text = columnsJson([
    column("status", "text", { values: [], rename_from: "status" }),
    column("state", "text", { rename_from: "stage" }),
  ]);
  assert.deepEqual(JSON.parse(text), [
    {
      name: "status",
      type: "text",
      description: "status of the lead",
      required: false,
      unique: false,
    },
    {
      name: "state",
      type: "text",
      description: "state of the lead",
      required: false,
      unique: false,
      rename_from: "stage",
    },
  ]);
});

test("a table as the API returns it is read for its definition alone", () => {
  const text = JSON.stringify({
    id: "c1",
    name: "leads",
    purpose: "People to contact",
    columns: [column("email", "text")],
    display_path: "org/o1/collections/leads",
    scope: "guild",
    guild: { id: "g1", name: "Sales" },
    access: "write",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    count: 3,
  });
  assert.deepEqual(parseTableJson(text), {
    name: "leads",
    purpose: "People to contact",
    columns: [column("email", "text")],
  });
});

test("a list of columns is a definition without a name or a purpose, and a column's missing fields are empty or false", () => {
  assert.deepEqual(parseTableJson('[{ "name": "score", "type": "number" }]'), {
    name: "",
    purpose: "",
    columns: [{ name: "score", type: "number", description: "", required: false, unique: false }],
  });
  assert.deepEqual(parseTableJson('{ "columns": [{ "type": "text", "values": null }] }'), {
    name: "",
    purpose: "",
    columns: [{ name: "", type: "text", description: "", required: false, unique: false }],
  });
});

test("a text that is not a table definition says why", () => {
  assert.match(errorOf("{ name: "), /^Not JSON: /);
  assert.match(errorOf('"leads"'), /^A table is an object/);
  assert.equal(errorOf('{ "name": "leads" }'), "columns must be a list of columns.");
  assert.equal(errorOf('{ "name": 4, "columns": [] }'), "name must be text.");
  assert.equal(errorOf('{ "purpose": [], "columns": [] }'), "purpose must be text.");
  assert.equal(errorOf('{ "guild_id": "g1", "columns": [] }'), 'Unknown field "guild_id".');
});

test("a column that is not one is named by its position and name", () => {
  assert.equal(errorOf("[4]"), "Column 1: must be an object.");
  assert.equal(
    errorOf('[{ "name": "a", "type": "text" }, { "name": "score", "type": "integer" }]'),
    "Column 2 (score): type must be one of text, number, boolean, datetime, array.",
  );
  assert.equal(
    errorOf('[{ "type": "text", "requred": true }]'),
    'Column 1 (unnamed): unknown field "requred".',
  );
  assert.equal(
    errorOf('[{ "name": 1, "type": "text" }]'),
    "Column 1 (unnamed): name must be text.",
  );
  assert.equal(
    errorOf('[{ "name": "a", "type": "text", "description": 1 }]'),
    "Column 1 (a): description must be text.",
  );
  assert.equal(
    errorOf('[{ "name": "a", "type": "text", "required": "yes" }]'),
    "Column 1 (a): required must be true or false.",
  );
  assert.equal(
    errorOf('[{ "name": "a", "type": "text", "unique": 1 }]'),
    "Column 1 (a): unique must be true or false.",
  );
  assert.equal(
    errorOf('[{ "name": "a", "type": "text", "values": "new" }]'),
    "Column 1 (a): values must be a list of texts.",
  );
});

test("against saved columns, a column continues the one of its name or the one rename_from names, and any other is new", () => {
  const saved = [column("status", "text"), column("score", "number")];
  const parsed = parseTableJson(
    JSON.stringify([
      { name: "status", type: "text" },
      { name: "points", type: "number", rename_from: "score" },
      { name: "notes", type: "text" },
    ]),
    saved,
  );
  assert.ok(!("error" in parsed));
  assert.deepEqual(
    parsed.columns.map((item) => [item.name, item.rename_from]),
    [
      ["status", "status"],
      ["points", "score"],
      ["notes", undefined],
    ],
  );
});

test("a rename_from that names no saved column is refused, on a new table too", () => {
  const text = '[{ "name": "points", "type": "number", "rename_from": "score" }]';
  assert.equal(
    errorOf(text, [column("status", "text")]),
    "Column 1 (points): rename_from must name a current column.",
  );
  assert.equal(errorOf(text), "Column 1 (points): rename_from must name a current column.");
});
