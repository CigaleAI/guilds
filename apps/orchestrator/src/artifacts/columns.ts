import { COLUMN_TYPES, type CollectionColumn, type ColumnType, type RecordBody, type RecordValue } from "../db/schema/index.js";
import { isObjectNode, type JsonObject, type JsonValue } from "../lib/json.js";
import { ArtifactError } from "./errors.js";

/**
 * The column dialect of a collection. A collection is a typed table: the
 * operator declares its columns, every record write is validated against
 * them, and State prints them to the agents that can read the collection.
 */

export const COLUMN_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
export const RESERVED_COLUMN_NAMES = ["id", "created_at", "updated_at", "created_by", "updated_by"] as const;
export const COLUMNS_MAX = 64;
export const COLUMN_DESCRIPTION_MAX = 1000;
export const COLUMN_VALUES_MAX = 50;
export const COLUMN_VALUE_MAX = 64;
export const ARRAY_ITEMS_MAX = 50;
export const ARRAY_ITEM_MAX = 2000;

const COLUMN_FIELDS = new Set(["name", "type", "description", "required", "unique", "values"]);
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

function isColumnType(value: JsonValue | undefined): value is ColumnType {
  return COLUMN_TYPES.some((type) => type === value);
}

/** Whether a value a caller sends is text, as a text or datetime column holds. */
export function isText(value: JsonValue | undefined): value is string {
  return typeof value === "string";
}

/** Whether a value a caller sends is a finite number, as a number column holds. */
export function isFiniteNumber(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Whether a value a caller sends is true or false, as a boolean column holds. */
function isTrueOrFalse(value: JsonValue | undefined): value is boolean {
  return value === true || value === false;
}

/**
 * Validates a column list as the operator, a coach, or a recipe sends it and
 * returns it normalised. Throws a 422 naming the first rule broken.
 */
export function parseColumns(raw: JsonValue): CollectionColumn[] {
  if (!Array.isArray(raw)) {
    throw new ArtifactError("columns must be an array", 422);
  }
  if (raw.length > COLUMNS_MAX) {
    throw new ArtifactError(`at most ${COLUMNS_MAX} columns`, 422);
  }
  const seen = new Set<string>();
  const columns = raw.map((item, index) => {
    if (!isObjectNode(item)) {
      throw new ArtifactError(`column ${index + 1}: must be an object`, 422);
    }
    const name = parseColumnName(item, index);
    if (seen.has(name)) {
      throw new ArtifactError(`column "${name}": duplicate name`, 422);
    }
    seen.add(name);
    return parseColumn(name, item);
  });
  const uniques = columns.filter((column) => column.unique).map((column) => column.name);
  if (uniques.length > 1) {
    throw new ArtifactError(`only one column can be unique (${uniques.join(", ")})`, 422);
  }
  return columns;
}

/** The name a declared column gives itself, at `index` in its list: it matches COLUMN_NAME_RE and is not reserved. */
function parseColumnName(item: JsonObject, index: number): string {
  const name = isText(item.name) ? item.name.trim() : "";
  const label = name || `column ${index + 1}`;
  if (!COLUMN_NAME_RE.test(name)) {
    throw new ArtifactError(`${describe(label)}: name must match ${COLUMN_NAME_RE.source}`, 422);
  }
  if (RESERVED_COLUMN_NAMES.some((reserved) => reserved === name)) {
    throw new ArtifactError(`column "${name}": name is reserved`, 422);
  }
  return name;
}

/** One declared column named `name`, normalised: known fields only, its type, description, flags, and closed list. */
function parseColumn(name: string, item: JsonObject): CollectionColumn {
  for (const field of Object.keys(item)) {
    if (!COLUMN_FIELDS.has(field)) {
      throw new ArtifactError(`column "${name}": unknown field "${field}"`, 422);
    }
  }
  if (!isColumnType(item.type)) {
    throw new ArtifactError(`column "${name}": type must be one of ${COLUMN_TYPES.join(", ")}`, 422);
  }
  const column: CollectionColumn = {
    name,
    type: item.type,
    description: parseColumnDescription(name, item.description),
    ...parseColumnFlags(name, item.type, item),
  };
  const values = parseColumnValues(name, item.type, item.values);
  if (values) {
    column.values = values;
  }
  return column;
}

/** A column's description: text of 1 to COLUMN_DESCRIPTION_MAX characters once trimmed. */
function parseColumnDescription(name: string, raw: JsonValue | undefined): string {
  const description = isText(raw) ? raw.trim() : "";
  if (!description) {
    throw new ArtifactError(`column "${name}": description is required`, 422);
  }
  if (description.length > COLUMN_DESCRIPTION_MAX) {
    throw new ArtifactError(
      `column "${name}": description must be at most ${COLUMN_DESCRIPTION_MAX} characters`,
      422,
    );
  }
  return description;
}

/** Whether a column of `type` is required and unique: each true or false when given, and unique only on text or number. */
function parseColumnFlags(
  name: string,
  type: ColumnType,
  item: JsonObject,
): Pick<CollectionColumn, "required" | "unique"> {
  if (item.required !== undefined && !isTrueOrFalse(item.required)) {
    throw new ArtifactError(`column "${name}": required must be true or false`, 422);
  }
  if (item.unique !== undefined && !isTrueOrFalse(item.unique)) {
    throw new ArtifactError(`column "${name}": unique must be true or false`, 422);
  }
  const unique = item.unique === true;
  if (unique && type !== "text" && type !== "number") {
    throw new ArtifactError(`column "${name}": unique needs a text or number column`, 422);
  }
  return { required: item.required === true, unique };
}

/** The closed list of a text or array column, null when it declares none. */
function parseColumnValues(name: string, type: ColumnType, raw: JsonValue | undefined): string[] | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (type !== "text" && type !== "array") {
    throw new ArtifactError(`column "${name}": values needs a text or array column`, 422);
  }
  const values = parseValues(raw);
  if (!values) {
    throw new ArtifactError(
      `column "${name}": values must be a list of 1 to ${COLUMN_VALUES_MAX} distinct non-empty ` +
        `strings of at most ${COLUMN_VALUE_MAX} characters`,
      422,
    );
  }
  return values;
}

function describe(label: string): string {
  return label.startsWith("column ") ? label : `column "${label}"`;
}

function parseValues(raw: JsonValue): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > COLUMN_VALUES_MAX) {
    return null;
  }
  const values: string[] = [];
  for (const item of raw) {
    if (!isText(item)) {
      return null;
    }
    const text = item.trim();
    if (!text || text.length > COLUMN_VALUE_MAX || values.includes(text)) {
      return null;
    }
    values.push(text);
  }
  return values;
}

export function columnNamed(columns: CollectionColumn[], name: string): CollectionColumn | null {
  return columns.find((column) => column.name === name) ?? null;
}

export function uniqueColumn(columns: CollectionColumn[]): CollectionColumn | null {
  return columns.find((column) => column.unique) ?? null;
}

function got(value: JsonValue | undefined): string {
  if (value === null) return "got null";
  if (Array.isArray(value)) return "got a list";
  if (value !== undefined && isObjectNode(value)) return "got an object";
  if (isText(value)) {
    const text = value.length > 40 ? `${value.slice(0, 40)}…` : value;
    return `got ${JSON.stringify(text)}`;
  }
  return `got ${String(value)}`;
}

/** Why a value does not fit its column, phrased for the model. */
export type ValueProblem = { ok: false; problem: string };

/** A value checked against its column: the value to store, of the type the column holds, or why it does not fit. */
export type Checked<T> = { ok: true; value: T } | ValueProblem;

/** A value checked against a column of any type. */
export type CheckedValue = Checked<RecordValue>;

function valueProblem(column: CollectionColumn, value: JsonValue | undefined, expected: string): ValueProblem {
  return { ok: false, problem: `column "${column.name}": expected ${expected}; ${got(value)}` };
}

/**
 * Checks one value against its column. Returns the value to store (datetime
 * values are normalised to UTC) or the problem, phrased for the model.
 */
export function checkValue(column: CollectionColumn, value: JsonValue | undefined): CheckedValue {
  switch (column.type) {
    case "text":
      return checkText(column, value);
    case "number":
      return checkNumber(column, value);
    case "boolean":
      return checkBoolean(column, value);
    case "datetime":
      return checkDatetime(column, value);
    case "array":
      return checkArrayValue(column, value);
  }
}

/** A text column's value: text, and one of the column's values when it has a closed list. */
export function checkText(column: CollectionColumn, value: JsonValue | undefined): Checked<string> {
  if (!isText(value)) {
    return valueProblem(column, value, column.values ? `one of ${column.values.join(", ")}` : "text");
  }
  if (column.values && !column.values.includes(value)) {
    return valueProblem(column, value, `one of ${column.values.join(", ")}`);
  }
  return { ok: true, value };
}

/** A number column's value: a finite number. */
export function checkNumber(column: CollectionColumn, value: JsonValue | undefined): Checked<number> {
  if (!isFiniteNumber(value)) {
    return valueProblem(column, value, "number");
  }
  return { ok: true, value };
}

/** A boolean column's value: true or false. */
export function checkBoolean(column: CollectionColumn, value: JsonValue | undefined): Checked<boolean> {
  if (!isTrueOrFalse(value)) {
    return valueProblem(column, value, "true or false");
  }
  return { ok: true, value };
}

/** A datetime column's value: an ISO 8601 datetime with a timezone, normalised to UTC. */
export function checkDatetime(column: CollectionColumn, value: JsonValue | undefined): Checked<string> {
  const normalised = isText(value) ? normalizeDatetime(value) : null;
  if (!normalised) {
    return valueProblem(column, value, "an ISO 8601 datetime with a timezone");
  }
  return { ok: true, value: normalised };
}

function checkArrayValue(column: CollectionColumn, value: JsonValue | undefined): Checked<string[]> {
  const expected = column.values ? `a list of ${column.values.join(", ")}` : "a list of text";
  if (!Array.isArray(value)) {
    return valueProblem(column, value, expected);
  }
  if (value.length > ARRAY_ITEMS_MAX) {
    return valueProblem(column, value, `a list of at most ${ARRAY_ITEMS_MAX} text items`);
  }
  const stored: string[] = [];
  for (const [index, item] of value.entries()) {
    const label = `item ${index + 1}`;
    if (!isText(item) || !item) {
      return { ok: false, problem: `column "${column.name}": ${label}: expected text; ${got(item)}` };
    }
    if (item.length > ARRAY_ITEM_MAX) {
      return {
        ok: false,
        problem: `column "${column.name}": ${label}: expected text of at most ${ARRAY_ITEM_MAX} characters; ${got(item)}`,
      };
    }
    if (column.values && !column.values.includes(item)) {
      return { ok: false, problem: `column "${column.name}": ${label}: expected one of ${column.values.join(", ")}; ${got(item)}` };
    }
    if (stored.includes(item)) {
      return { ok: false, problem: `column "${column.name}": ${label}: duplicate ${JSON.stringify(item)}` };
    }
    stored.push(item);
  }
  return { ok: true, value: stored };
}

/** An ISO 8601 datetime with a timezone, normalised to UTC; null otherwise. */
export function normalizeDatetime(value: string): string | null {
  const text = value.trim();
  if (!DATETIME_RE.test(text)) {
    return null;
  }
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toISOString();
}

function unknownColumn(columns: CollectionColumn[], name: string): string {
  const declared = columns.map((column) => column.name).join(", ");
  return `column "${name}": unknown column; declared columns are ${declared || "(none)"}`;
}

/** A new record's body checked against the columns: the body it stores, and every problem found. */
export type CheckedRecord = { body: RecordBody; problems: string[] };

/** A patch checked against the columns: the values it sets, the columns it clears, and every problem found. */
export type CheckedRecordPatch = { set: RecordBody; clear: string[]; problems: string[] };

/**
 * Validates the whole body of a new record, each value as the caller sent it.
 * Unknown columns, missing required columns, and values of the wrong shape are
 * all reported at once.
 */
export function validateAdd(columns: CollectionColumn[], body: JsonObject): CheckedRecord {
  const problems: string[] = [];
  const stored: RecordBody = {};
  for (const name of Object.keys(body)) {
    if (!columnNamed(columns, name)) {
      problems.push(unknownColumn(columns, name));
    }
  }
  for (const column of columns) {
    const value = body[column.name];
    if (value === undefined || value === null) {
      if (column.required) {
        problems.push(`column "${column.name}": required`);
      }
      continue;
    }
    const checked = checkValue(column, value);
    if (checked.ok) {
      stored[column.name] = checked.value;
    } else {
      problems.push(checked.problem);
    }
  }
  return { body: stored, problems };
}

/**
 * Validates the columns present in a patch, each value as the caller sent it.
 * `null` clears an optional column and is a problem on a required one.
 */
export function validatePatch(columns: CollectionColumn[], patch: JsonObject): CheckedRecordPatch {
  const problems: string[] = [];
  const set: RecordBody = {};
  const clear: string[] = [];
  for (const [name, value] of Object.entries(patch)) {
    const column = columnNamed(columns, name);
    if (!column) {
      problems.push(unknownColumn(columns, name));
      continue;
    }
    if (value === undefined) {
      continue;
    }
    if (value === null) {
      if (column.required) {
        problems.push(`column "${column.name}": required; cannot be cleared`);
      } else {
        clear.push(column.name);
      }
      continue;
    }
    const checked = checkValue(column, value);
    if (checked.ok) {
      set[column.name] = checked.value;
    } else {
      problems.push(checked.problem);
    }
  }
  return { set, clear, problems };
}

/** Problems a stored record has against the current columns. */
export function recordProblems(columns: CollectionColumn[], body: RecordBody): string[] {
  const problems: string[] = [];
  for (const name of Object.keys(body)) {
    if (!columnNamed(columns, name)) {
      problems.push(unknownColumn(columns, name));
    }
  }
  for (const column of columns) {
    const value = body[column.name];
    if (value === undefined) {
      if (column.required) {
        problems.push(`column "${column.name}": required`);
      }
      continue;
    }
    const checked = checkValue(column, value);
    if (!checked.ok) {
      problems.push(checked.problem);
    }
  }
  return problems;
}

export function recordRejected(problems: string[]): ArtifactError {
  return new ArtifactError(["record rejected", ...problems.map((problem) => `- ${problem}`)].join("\n"), 422);
}

/** The normalised unique value the store compares records by. */
export function normalizeIdentity(column: CollectionColumn, value: RecordValue | undefined): string | null {
  if (column.type === "number") {
    return isFiniteNumber(value) ? String(value) : null;
  }
  if (!isText(value)) {
    return null;
  }
  const text = value.normalize("NFC").trim().toLowerCase();
  return text || null;
}

export function identityFor(columns: CollectionColumn[], body: RecordBody): string | null {
  const column = uniqueColumn(columns);
  return column ? normalizeIdentity(column, body[column.name]) : null;
}

/** One line per column for hints: `status (text: new | done, required)`. */
export function describeColumn(column: CollectionColumn): string {
  const type = column.values ? `${column.type}: ${column.values.join(" | ")}` : column.type;
  const flags = [column.required ? "required" : "", column.unique ? "unique" : ""].filter(Boolean);
  return `${column.name} (${[type, ...flags].join(", ")})`;
}

/** A column as State prints it: its name, type, closed list, the flags it sets, and its description. */
export type CatalogColumn = Pick<CollectionColumn, "name" | "type" | "description"> &
  Partial<Pick<CollectionColumn, "values">> & { required?: true; unique?: true };

/** The compact column list State prints for a collection. */
export function columnCatalog(columns: CollectionColumn[]): CatalogColumn[] {
  return columns.map((column) => ({
    name: column.name,
    type: column.type,
    ...(column.values ? { values: column.values } : {}),
    ...(column.required ? { required: true } : {}),
    ...(column.unique ? { unique: true } : {}),
    description: column.description,
  }));
}

/** One column a change renames: its previous name and its new one. */
export type ColumnRename = { from: string; to: string };

/** A replacement of a live collection's columns: the columns it stores, the columns it renames, and the names it drops. */
export type ColumnChange = { columns: CollectionColumn[]; renamed: ColumnRename[]; removed: string[] };

/**
 * What changes when the columns of a live collection are replaced: renamed
 * columns move their key in every record, removed columns drop it. A rename
 * is a column whose `rename_from` names a previous column; the field is
 * consumed here and never stored.
 */
export function parseColumnChange(previous: CollectionColumn[], raw: JsonValue): ColumnChange {
  if (!Array.isArray(raw)) {
    throw new ArtifactError("columns must be an array", 422);
  }
  const renamed: ColumnRename[] = [];
  const stripped = raw.map((item): JsonValue => {
    if (!isObjectNode(item) || !("rename_from" in item)) {
      return item;
    }
    const { rename_from: from, ...rest } = item;
    const to = isText(rest.name) ? rest.name.trim() : "";
    if (!isText(from) || !previous.some((column) => column.name === from)) {
      throw new ArtifactError(`column "${to}": rename_from must name a current column`, 422);
    }
    if (from !== to) {
      renamed.push({ from, to });
    }
    return rest;
  });
  const columns = parseColumns(stripped);
  const kept = new Set([...columns.map((column) => column.name), ...renamed.map((item) => item.from)]);
  const removed = previous.map((column) => column.name).filter((name) => !kept.has(name));
  return { columns, renamed, removed };
}
