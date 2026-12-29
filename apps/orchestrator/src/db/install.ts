import type { InferSelectModel } from "drizzle-orm";
import { newId } from "../lib/ids.js";
import { RowMissing } from "./errors.js";
import type { Queryable } from "./pg.js";
import type { install } from "./schema/index.js";

/**
 * The id of this install, the same for as long as its database lives: the first call writes it.
 * Two orchestrators that start at once on one database get the same.
 */
export async function installId(db: Queryable): Promise<string> {
  await db.query("INSERT INTO install (id) VALUES ($1) ON CONFLICT (singleton) DO NOTHING", [newId("install")]);
  const result = await db.query<Pick<InferSelectModel<typeof install>, "id">>("SELECT id FROM install");
  const row = result.rows[0];
  if (row === undefined) {
    throw new RowMissing("install id insert failed");
  }
  return row.id;
}
