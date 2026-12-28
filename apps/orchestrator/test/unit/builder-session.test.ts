import assert from "node:assert/strict";
import { test } from "node:test";
import { usesLogins } from "../../src/builder/session.js";
import type { BuilderSessionRow } from "../../src/db/builder.js";
import type { Queryable } from "../../src/db/pg.js";
import { userRow } from "../helpers/users.js";

const user = userRow({ id: "user_operator" });

/** A database that holds `session`, whose recipe was applied when `applied` is. */
function sessionDatabase(session: BuilderSessionRow | null, applied = false): Queryable {
  const applies = applied ? [{}] : [];
  return {
    query: async (sql: string) => ({ rows: sql.includes("FROM recipe_applies") ? applies : session ? [session] : [] }),
  } as never;
}

function builderSession(fields: Partial<BuilderSessionRow>): BuilderSessionRow {
  return { id: "session-1", recipe_id: "recipe-1", status: "active", created_by_user_id: "user_operator", ...fields } as never;
}

test("a Builder session uses logins only for its creator", async () => {
  assert.equal(await usesLogins(sessionDatabase(builderSession({})), "session-1", user), true);
  for (const created_by_user_id of ["user_teammate", null]) {
    assert.equal(await usesLogins(sessionDatabase(builderSession({ created_by_user_id })), "session-1", user), false);
  }
});

test("a Builder session uses no login once it is blocked or its recipe was applied", async () => {
  assert.equal(await usesLogins(sessionDatabase(builderSession({ status: "blocked" })), "session-1", user), false);
  assert.equal(await usesLogins(sessionDatabase(builderSession({}), true), "session-1", user), false);
});

test("a Builder session that is gone uses no login", async () => {
  assert.equal(await usesLogins(sessionDatabase(null), "session-1", user), false);
});
