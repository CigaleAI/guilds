// A Builder session as the Builder's modules read it: whose it is, its lock, and whether its coach
// may use logins for a user.

import type pg from "pg";
import { ConversationError } from "../conversation/errors.js";
import { getBuilderSession, lockBuilderSession, type BuilderSessionRow } from "../db/builder.js";
import { getMembership } from "../db/orgs.js";
import { type Queryable, withTransaction } from "../db/pg.js";
import { recipeHasApply } from "../db/recipe-applies.js";
import type { UserRow } from "../db/users.js";

/** The session `sessionId` names when it is `userId`'s own in `orgId`; a 404 ConversationError otherwise. */
export async function readOwnedBuilderSession(
  db: Queryable,
  sessionId: string,
  userId: string,
  orgId: string,
): Promise<BuilderSessionRow> {
  const session = await getBuilderSession(db, sessionId);
  if (!session || session.org_id !== orgId) {
    throw new ConversationError(404, "builder session not found");
  }
  if (session.created_by_user_id && session.created_by_user_id !== userId) {
    throw new ConversationError(404, "builder session not found");
  }
  return session;
}

/** The session as it stands now, or null when `user` can no longer act on it. */
export async function rereadOwnedBuilderSession(
  db: Queryable,
  session: Pick<BuilderSessionRow, "id" | "org_id">,
  user: UserRow,
): Promise<BuilderSessionRow | null> {
  if ((await getMembership(db, session.org_id, user.id)) === null) {
    return null;
  }
  try {
    return await readOwnedBuilderSession(db, session.id, user.id, session.org_id);
  } catch (error) {
    if (error instanceof ConversationError) {
      return null;
    }
    throw error;
  }
}

/** Runs `fn` in a transaction that holds the session's lock, with the session as it was locked. */
export function withLockedBuilderSession<T>(
  db: Queryable,
  sessionId: string,
  fn: (client: pg.PoolClient, session: BuilderSessionRow) => Promise<T>,
): Promise<T> {
  return withTransaction(db, async (client) => {
    const session = await lockBuilderSession(client, sessionId);
    if (!session) {
      throw new ConversationError(404, "builder session not found");
    }
    return fn(client, session);
  });
}

/**
 * Whether the session's coach may use logins for `user`, by the session as it stands in `db` now: only
 * for the session's creator, while the session is active and its recipe was never applied. A session
 * without a creator uses none. An apply ends the design for good, even one aborted since.
 */
export async function usesLogins(
  db: Queryable,
  sessionId: BuilderSessionRow["id"],
  user: Pick<UserRow, "id">,
): Promise<boolean> {
  const session = await getBuilderSession(db, sessionId);
  return (
    session !== null &&
    session.created_by_user_id === user.id &&
    session.status === "active" &&
    !(await recipeHasApply(db, session.recipe_id))
  );
}
