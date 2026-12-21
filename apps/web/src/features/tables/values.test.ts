import assert from "node:assert/strict";
import { test } from "node:test";
import type { Column } from "../../api/types/tables";
import {
  columnErrors,
  columnsForSave,
  columnsSaveDisabledReasons,
  describeChanges,
  fieldError,
  fieldText,
  fits,
  isColumnType,
  isNewTableReady,
  isTableTab,
  newTableProblems,
  parseField,
  recordChanges,
  recordErrors,
  tableNameError,
  whereOf,
} from "./values";

function column(name: string, type: Column["type"], extra: Partial<Column> = {}): Column {
  return { name, type, description: "d", required: false, unique: false, ...extra };
}

test("a table name is lowercase letters, digits, _ and -, starting with a letter", () => {
  assert.equal(tableNameError(" degen-projects "), undefined);
  assert.match(tableNameError("Degen") ?? "", /^Lowercase/);
  assert.match(tableNameError("") ?? "", /^Lowercase/);
});

test("a new table needs a valid name, a purpose and columns that save", () => {
  const columns = [column("score", "number")];
  assert.equal(isNewTableReady("scores", "Track scores", columns), true);
  assert.equal(isNewTableReady("", "Track scores", columns), false);
  assert.equal(isNewTableReady("scores", " ", columns), false);
  assert.equal(isNewTableReady("scores", "Track scores", []), false);
  assert.equal(isNewTableReady("scores", "Track scores", [column("id", "number")]), false);
});

test("a new table's problems are one line each: its name, its purpose, its columns", () => {
  assert.deepEqual(newTableProblems("scores", "Track scores", [column("score", "number")]), []);
  assert.deepEqual(
    newTableProblems("Scores", " ", [column("score", "number"), column("id", "number")]),
    [
      "Name: Lowercase letters, digits, _ and -, starting with a letter.",
      "Purpose: say what the table tracks.",
      'Column 2 (id): "id" is reserved.',
    ],
  );
  assert.deepEqual(newTableProblems("scores", "p".repeat(401), []), [
    "Purpose: at most 400 characters.",
    "Columns: at least one.",
  ]);
});

test("a column type is one the server stores", () => {
  assert.equal(isColumnType("datetime"), true);
  assert.equal(isColumnType("date"), false);
});

test("a table tab is records, columns or access", () => {
  assert.equal(isTableTab("columns"), true);
  assert.equal(isTableTab("settings"), false);
  assert.equal(isTableTab(undefined), false);
});

test("values fit their column, including allowed values", () => {
  assert.equal(fits("watch", column("status", "text", { values: ["watch", "ignore"] })), true);
  assert.equal(fits("other", column("status", "text", { values: ["watch", "ignore"] })), false);
  assert.equal(fits("3", column("score", "number")), false);
  assert.equal(fits(null, column("score", "number")), true);
  assert.equal(fits(["a"], column("tags", "array")), true);
});

test("form text becomes a typed value, null when empty", () => {
  assert.deepEqual(parseField(" 42 ", column("score", "number")), { value: 42 });
  assert.deepEqual(parseField("abc", column("score", "number")), { error: "A number." });
  assert.deepEqual(parseField("", column("score", "number")), { value: null });
  assert.deepEqual(parseField("a, b ,,c", column("tags", "array")), { value: ["a", "b", "c"] });
  assert.deepEqual(parseField("true", column("done", "boolean")), { value: true });
  assert.equal(fieldText(["a", "b"], column("tags", "array")), "a, b");
});

test("a list column with allowed values takes only those values", () => {
  const tags = column("tags", "array", { values: ["red", "blue"] });
  assert.deepEqual(parseField("red, blue", tags), { value: ["red", "blue"] });
  assert.deepEqual(parseField("red, green", tags), { error: "Only red, blue." });
  assert.equal(fieldError("green", tags), "Only red, blue.");
});

test("a record's list left as loaded keeps values it no longer allows; a changed one cannot", () => {
  const columns = [column("note", "text"), column("tags", "array", { values: ["red", "blue"] })];
  const loaded = { note: "a", tags: "red, green" };
  assert.deepEqual(recordErrors(columns, { note: "b", tags: "red, green" }, loaded), {});
  assert.deepEqual(recordErrors(columns, { note: "a", tags: "green" }, loaded), {
    tags: "Only red, blue.",
  });
  assert.deepEqual(recordErrors(columns, { note: "a", tags: "red, blue" }, loaded), {});
});

test("a record's field left as loaded is still checked for its type and being required", () => {
  const columns = [column("score", "number"), column("name", "text", { required: true })];
  assert.deepEqual(recordErrors(columns, { score: "abc", name: "" }, { score: "abc", name: "" }), {
    score: "A number.",
    name: "Required.",
  });
});

test("a field's error is why its text does not parse, or that a required column is empty", () => {
  assert.equal(fieldError("abc", column("score", "number")), "A number.");
  assert.equal(fieldError(" ", column("score", "number", { required: true })), "Required.");
  assert.equal(fieldError("", column("score", "number")), undefined);
  assert.equal(fieldError("3", column("score", "number", { required: true })), undefined);
});

test("saving fields sends each changed column of every type with its typed value", () => {
  const columns = [
    column("note", "text"),
    column("status", "text", { values: ["watch", "ignore"] }),
    column("score", "number"),
    column("done", "boolean"),
    column("due", "datetime"),
    column("tags", "array"),
  ];
  const loaded = { note: "a", status: "watch", score: "1", done: "false", due: "", tags: "x" };
  const texts = {
    note: "b",
    status: "ignore",
    score: "2.5",
    done: "true",
    due: "2026-11-13T10:00",
    tags: "x, y",
  };
  assert.deepEqual(recordChanges(columns, texts, loaded), {
    note: "b",
    status: "ignore",
    score: 2.5,
    done: true,
    due: new Date("2026-11-13T10:00").toISOString(),
    tags: ["x", "y"],
  });
});

test("saving fields leaves out unchanged columns and clears emptied ones", () => {
  const columns = [column("note", "text"), column("score", "number")];
  assert.deepEqual(recordChanges(columns, { note: "a", score: "" }, { note: "a", score: "4" }), {
    score: null,
  });
  assert.deepEqual(recordChanges(columns, { note: "a" }, { note: "a" }), {});
});

test("saving fields leaves out a column whose text does not parse", () => {
  const columns = [column("score", "number"), column("note", "text")];
  assert.deepEqual(recordChanges(columns, { score: "abc", note: "b" }, { score: "1", note: "a" }), {
    note: "b",
  });
});

test("filters become the server's where", () => {
  const columns = [column("score", "number"), column("status", "text"), column("done", "boolean")];
  assert.deepEqual(
    whereOf(
      {
        id: { value: "7" },
        score: { from: "10", to: "20" },
        status: { value: "(empty)" },
        done: { value: "true" },
      },
      columns,
    ),
    { id: 7, score: { gte: 10, lte: 20 }, status: null, done: true },
  );
  assert.deepEqual(whereOf({ score: { from: "5", to: "5" } }, columns), { score: 5 });
});

test("a range with one end set matches from it or up to it", () => {
  const columns = [column("score", "number"), column("seen", "datetime")];
  assert.deepEqual(
    whereOf({ score: { from: "3" }, seen: { to: "2026-01-02T00:00:00Z" } }, columns),
    { score: { gte: 3 }, seen: { lte: "2026-01-02T00:00:00.000Z" } },
  );
});

test("unset filters and unknown columns put no condition in the where", () => {
  const columns = [column("score", "number"), column("status", "text")];
  assert.deepEqual(
    whereOf(
      {
        id: { value: " " },
        score: { from: " ", value: "4" },
        status: { value: "" },
        gone: { value: "x" },
      },
      columns,
    ),
    {},
  );
  assert.deepEqual(whereOf({ status: { value: "open" } }, columns), { status: "open" });
});

test("a time fits a datetime column and a boolean a boolean column", () => {
  assert.equal(fits("2026-01-02T00:00:00Z", column("seen", "datetime")), true);
  assert.equal(fits("someday", column("seen", "datetime")), false);
  assert.equal(fits(false, column("done", "boolean")), true);
  assert.equal(fits(["a", "b"], column("tags", "array", { values: ["a"] })), false);
  assert.equal(fits(3, column("tags", "array")), false);
});

test("columns for save drop empty values and values on the wrong type", () => {
  assert.deepEqual(
    columnsForSave([
      {
        name: " date ",
        type: "datetime",
        description: " when ",
        required: false,
        unique: false,
        values: [],
      },
      {
        name: "status",
        type: "text",
        description: "state",
        required: true,
        unique: false,
        values: ["open", "closed"],
      },
      {
        name: "note",
        type: "text",
        description: "free",
        required: false,
        unique: false,
        values: [],
      },
    ]),
    [
      { name: "date", type: "datetime", description: "when", required: false, unique: false },
      {
        name: "status",
        type: "text",
        description: "state",
        required: true,
        unique: false,
        values: ["open", "closed"],
      },
      { name: "note", type: "text", description: "free", required: false, unique: false },
    ],
  );
});

test("column definitions are checked like the server does", () => {
  const errors = columnErrors([
    column("id", "text"),
    column("Name", "text"),
    column("slug", "text", { unique: true }),
    column("score", "number", { unique: true }),
    column("tags", "array", { unique: false, description: "" }),
  ]);
  assert.match(errors.get(0) ?? "", /reserved/);
  assert.match(errors.get(1) ?? "", /Lowercase/);
  assert.equal(errors.has(2), false);
  assert.match(errors.get(3) ?? "", /one column/);
  assert.match(errors.get(4) ?? "", /Describe/);
});

test("why columns cannot be saved: saving alone while a save runs, else no change and each column's error by position and name", () => {
  const reasons = (columns: Column[], changed: boolean, saving = false) =>
    columnsSaveDisabledReasons(columns, columnErrors(columns), changed, saving);
  const valid = [column("status", "text")];
  assert.deepEqual(reasons(valid, false), ["No column changes to save."]);
  assert.deepEqual(reasons(valid, true), []);
  assert.deepEqual(reasons(valid, false, true), ["Saving columns…"]);
  assert.deepEqual(reasons([column("Bad", "text")], true, true), ["Saving columns…"]);

  assert.deepEqual(
    reasons(
      [
        column("status", "text"),
        column("  ", "text"),
        column("id", "text"),
        column("status", "text"),
        column("notes", "text", { description: " " }),
        column("flag", "boolean", { unique: true }),
        column("tags", "array", { values: Array.from({ length: 51 }, (_, at) => `v${at}`) }),
        column("email", "text", { unique: true }),
        column("code", "number", { unique: true }),
      ],
      true,
    ),
    [
      "Column 2 (unnamed): Lowercase letters, digits and _, starting with a letter.",
      'Column 3 (id): "id" is reserved.',
      "Column 4 (status): Another column has this name.",
      "Column 5 (notes): Describe the column for the agents.",
      "Column 6 (flag): Only a text or number column can be unique.",
      "Column 7 (tags): At most 50 values.",
      "Column 8 (email): Only one column can be unique.",
      "Column 9 (code): Only one column can be unique.",
    ],
  );
  assert.deepEqual(reasons([column("Bad", "text")], false), [
    "No column changes to save.",
    "Column 1 (Bad): Lowercase letters, digits and _, starting with a letter.",
  ]);

  const many = Array.from({ length: 65 }, (_, at) => column(`c${at}`, "text"));
  assert.deepEqual(reasons(many, true), ["At most 64 columns."]);
});

test("a columns edit is described change by change", () => {
  const before = [column("status", "text"), column("score", "number"), column("old", "text")];
  const after = [
    { ...column("state", "text"), rename_from: "status" },
    column("score", "text"),
    column("added", "boolean"),
  ];
  assert.deepEqual(describeChanges(before, after), [
    "Rename status to state",
    "Change score from number to text",
    "Add added (boolean)",
    "Remove old and its values",
  ]);
});

test("a description-only edit is a change", () => {
  assert.deepEqual(
    describeChanges(
      [column("status", "text")],
      [column("status", "text", { description: "state" })],
    ),
    ["Change the description of status"],
  );
});
