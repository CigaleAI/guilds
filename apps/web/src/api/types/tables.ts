/**
 * Shapes of the orchestrator's JSON API for tables, as the app reads them. Timestamps are ISO-8601
 * in UTC.
 */

export type ColumnType = "text" | "number" | "boolean" | "datetime" | "array";

/** What a record holds in one column: text or a datetime, a number, a boolean, or an array's items. */
export type RecordValue = string | number | boolean | string[];

/** A record's values, by column name. */
export type RecordBody = Record<string, RecordValue>;

/** A record's changed values, by column name; null clears one. */
export type RecordChanges = Record<string, RecordValue | null>;

/** One column of a database: its type, whether it is required or unique, and its allowed values. */
export type Column = {
  name: string;
  type: ColumnType;
  description: string;
  required: boolean;
  unique: boolean;
  /** Allowed values, for text and array columns. */
  values?: string[];
};

/**
 * A database: records with typed columns, placed in a guild or at the organisation. Its access list
 * says who reaches it. A Prompt embeds one as `![[org/<org_id>/collections/<name>]]`.
 */
export type Collection = {
  id: string;
  name: string;
  purpose: string;
  columns: Column[];
  display_path: string;
  scope: "org" | "guild";
  guild: { id: string; name: string } | null;
  created_at: string;
  updated_at: string;
  /** Live records. */
  count?: number;
};

/** A record: its id, its column values, and who last wrote it. */
export type CollectionRecord = {
  id: number;
  created_at: string;
  updated_at: string;
  updated_by: string | null;
  version: number;
  display_path: string;
  [column: string]: RecordValue | null;
};

export type RecordsPage = { total: number; records: CollectionRecord[]; columns: Column[] };

/** A record's changed values; null clears one. */
export type RecordUpdate = { recordId: number; body: RecordChanges };

/** The same changed values for several records, by id; null clears one. */
export type RecordsUpdate = { recordIds: readonly number[]; body: RecordChanges };

/** A record a bulk edit saved, with the values of it that still do not fit their columns. */
export type RecordUpdated = { recordId: number; warnings: string[] };

/** A record a bulk edit could not save, and the server's reason. */
export type RecordUpdateFailure = { recordId: number; reason: string };

/** What a bulk edit did: the records it saved and those it could not, each in the order asked. */
export type RecordsUpdateOutcome = { updated: RecordUpdated[]; failed: RecordUpdateFailure[] };

/** The bounds a number or time column falls between, each inclusive. */
export type RecordRange = { gte?: number | string; lte?: number | string };

/** What one column must hold for a record to match: a value, null for empty, or a range. */
export type RecordCondition = string | number | boolean | null | RecordRange;

/** The `where` of a records query: each filtered column's condition, by column name. */
export type RecordWhere = Record<string, RecordCondition>;

/** How a records view asks: a ranked search, or exact filters with an order and a page. */
export type RecordsQuery = {
  query?: string;
  where?: RecordWhere;
  order?: { column: string; direction: "asc" | "desc" };
  limit: number;
  offset: number;
};

/** A column as a database definition sends it; `rename_from` renames a current column. */
export type ColumnInput = Column & { rename_from?: string };

export type DatabaseInput = {
  name: string;
  purpose: string;
  columns: ColumnInput[];
  guild_id: string | null;
};
