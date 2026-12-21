import type { Column, ColumnInput } from "../../api/types/tables";
import {
  isBoolean,
  isJsonObject,
  isString,
  isStringList,
  type JsonObject,
  type JsonValue,
} from "../../api/wire";
import { columnTypes, isColumnType } from "./values";

/** A table's definition as its JSON text gives it: its name, its purpose and its columns. */
export type TableDefinition = { name: string; purpose: string; columns: ColumnInput[] };

/** What a JSON text holds: a table's definition, or why it is not one. */
export type TableJsonResult = TableDefinition | { error: string };

/** The fields the API returns with a table that are not part of its definition. */
const readOnlyFields = [
  "id",
  "display_path",
  "scope",
  "guild",
  "access",
  "created_at",
  "updated_at",
  "count",
];
const definitionFields = ["name", "purpose", "columns"];
const columnFields = ["name", "type", "description", "required", "unique", "values", "rename_from"];

/** A column as JSON holds it: allowed values only when it lists some, `rename_from` only on a rename. */
function columnJson(column: ColumnInput): JsonObject {
  const renamed = column.rename_from !== undefined && column.rename_from !== column.name;
  return {
    name: column.name,
    type: column.type,
    description: column.description,
    required: column.required,
    unique: column.unique,
    ...(column.values?.length ? { values: column.values } : {}),
    ...(renamed ? { rename_from: column.rename_from } : {}),
  };
}

/** A table's columns as JSON text. */
export function columnsJson(columns: readonly ColumnInput[]): string {
  return JSON.stringify(columns.map(columnJson), null, 2);
}

/** A table's definition as JSON text. */
export function tableJson(table: TableDefinition): string {
  const definition: JsonObject = {
    name: table.name,
    purpose: table.purpose,
    columns: table.columns.map(columnJson),
  };
  return JSON.stringify(definition, null, 2);
}

/** A JSON text's value, or why the text is not JSON. */
function readJson(text: string): { value: JsonValue } | { error: string } {
  try {
    const value: JsonValue = JSON.parse(text);
    return { value };
  } catch (error) {
    return { error: `Not JSON: ${error instanceof Error ? error.message : "it does not parse"}` };
  }
}

/** The first field of an object that is not among those allowed. */
function unknownField(value: JsonObject, allowed: readonly string[]): string | undefined {
  return Object.keys(value).find((field) => !allowed.includes(field));
}

/** A field a column may leave out: what it must be when given, in words, and whether a value is that. */
type OptionalColumnField = { field: string; kind: string; fits: (value: JsonValue) => boolean };

const optionalColumnFields: readonly OptionalColumnField[] = [
  { field: "name", kind: "text", fits: isString },
  { field: "description", kind: "text", fits: isString },
  { field: "required", kind: "true or false", fits: isBoolean },
  { field: "unique", kind: "true or false", fits: isBoolean },
  {
    field: "values",
    kind: "a list of texts",
    fits: (value) => value === null || isStringList(value),
  },
];

/** Why a column's fields are not a column's, apart from its rename; undefined when they are. */
function columnShapeError(value: JsonObject): string | undefined {
  const unknown = unknownField(value, columnFields);
  if (unknown !== undefined) return `unknown field "${unknown}".`;
  if (!isColumnType(value.type)) return `type must be one of ${columnTypes.join(", ")}.`;
  const broken = optionalColumnFields.find((rule) => {
    const given = value[rule.field];
    return given !== undefined && !rule.fits(given);
  });
  return broken ? `${broken.field} must be ${broken.kind}.` : undefined;
}

/**
 * The saved column a JSON column continues: the one its `rename_from` names, else the one of its
 * own name; none for a new column. A `rename_from` that names no saved column is an error.
 */
function columnOrigin(
  value: JsonObject,
  name: string,
  saved: readonly Column[],
): { origin: string | undefined } | { error: string } {
  const isSaved = (candidate: string) => saved.some((column) => column.name === candidate);
  if (value.rename_from === undefined) return { origin: isSaved(name) ? name : undefined };
  if (!isString(value.rename_from) || !isSaved(value.rename_from)) {
    return { error: "rename_from must name a current column." };
  }
  return { origin: value.rename_from };
}

/** One column of a JSON text, or why it is not a column, said of the column at that position. */
function parseColumn(
  value: JsonValue,
  index: number,
  saved: readonly Column[],
): { column: ColumnInput } | { error: string } {
  if (!isJsonObject(value)) return { error: `Column ${index + 1}: must be an object.` };
  const name = isString(value.name) ? value.name : "";
  const fail = (reason: string) => ({
    error: `Column ${index + 1} (${name.trim() || "unnamed"}): ${reason}`,
  });
  const shapeError = columnShapeError(value);
  if (shapeError !== undefined || !isColumnType(value.type)) return fail(shapeError ?? "");
  const origin = columnOrigin(value, name, saved);
  if ("error" in origin) return fail(origin.error);
  const column: ColumnInput = {
    name,
    type: value.type,
    description: isString(value.description) ? value.description : "",
    required: value.required === true,
    unique: value.unique === true,
  };
  if (isStringList(value.values) && value.values.length > 0) column.values = value.values;
  if (origin.origin !== undefined) column.rename_from = origin.origin;
  return { column };
}

/** The columns of a JSON list, or why the first that is not a column is not one. */
function parseColumns(
  values: readonly JsonValue[],
  saved: readonly Column[],
): { columns: ColumnInput[] } | { error: string } {
  const columns: ColumnInput[] = [];
  for (const [index, value] of values.entries()) {
    const parsed = parseColumn(value, index, saved);
    if ("error" in parsed) return parsed;
    columns.push(parsed.column);
  }
  return { columns };
}

/** Why a JSON object is not a table's definition, apart from its columns; undefined when it is. */
function definitionShapeError(value: JsonObject): string | undefined {
  const unknown = unknownField(value, [...definitionFields, ...readOnlyFields]);
  if (unknown !== undefined) return `Unknown field "${unknown}".`;
  if (value.name !== undefined && !isString(value.name)) return "name must be text.";
  if (value.purpose !== undefined && !isString(value.purpose)) return "purpose must be text.";
  if (!Array.isArray(value.columns)) return "columns must be a list of columns.";
  return undefined;
}

/** The table definition a JSON object holds, or why it is not one. */
function parseDefinition(value: JsonObject, saved: readonly Column[]): TableJsonResult {
  const shapeError = definitionShapeError(value);
  if (shapeError !== undefined || !Array.isArray(value.columns)) {
    return { error: shapeError ?? "" };
  }
  const parsed = parseColumns(value.columns, saved);
  if ("error" in parsed) return parsed;
  return {
    name: isString(value.name) ? value.name : "",
    purpose: isString(value.purpose) ? value.purpose : "",
    columns: parsed.columns,
  };
}

/**
 * The table definition a JSON text holds: an object with `name`, `purpose` and `columns`, or a list
 * of columns alone. A name or purpose left out is empty, and the fields the API returns with a
 * table are ignored. A column takes its type from `type`; the fields it leaves out are empty or
 * false. Against a table's saved columns, a column continues the saved one of its name, or the one
 * its `rename_from` names; any other column is new.
 */
export function parseTableJson(text: string, saved: readonly Column[] = []): TableJsonResult {
  const read = readJson(text);
  if ("error" in read) return read;
  const { value } = read;
  if (Array.isArray(value)) return parseDefinition({ columns: value }, saved);
  if (isJsonObject(value)) return parseDefinition(value, saved);
  return { error: "A table is an object with name, purpose and columns, or a list of columns." };
}
