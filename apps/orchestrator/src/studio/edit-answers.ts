// An edit request as the operator reads and answers it from a Studio session's log: its view, and
// the apply or decline that resolves it.

import type { ItemAccessChange } from "../artifacts/access-lists.js";
import { getConversationMessage, updateConversationMessage } from "../db/conversations.js";
import { hiddenGuildsFor } from "../db/guilds.js";
import type { Queryable } from "../db/pg.js";
import { updateStudioSession, type StudioSessionRow } from "../db/studio.js";
import type { UserRow } from "../db/users.js";
import type { RoutineChange } from "../schedules/operator.js";
import { isAccessTool } from "./access.js";
import { undoAgentProfile } from "./agent-profiles.js";
import { isCrossGuildEdit } from "./cross-guild-edits.js";
import {
  applyEdit,
  editStatus,
  findEditRecord,
  markEdit,
  viewEdit,
  type AgentRename,
  type AppliedEdit,
  type EditDeps,
  type EditRecord,
  type EditScope,
  type StudioEditView,
} from "./edits.js";
import { StudioConflictError, StudioError, StudioUnprocessableError } from "./errors.js";
import { clearLostFocus } from "./guild-focus.js";
import { withLockedSession } from "./session-lock.js";
import { assertLive, listSessionMessages, sourceGuildSnapshot, type LiveStudioSession } from "./session.js";

/** What applying an edit request writes through, and the guild channels its change is announced on. */
export type EditAnswerDeps = EditDeps & {
  publishFilesChanged?: ((guildId: string) => Promise<void>) | undefined;
  publishRoutinesChanged?: ((guildId: string, change: RoutineChange) => Promise<void>) | undefined;
  publishItemAccessChanged?: ((guildId: string, change: ItemAccessChange) => Promise<void>) | undefined;
};

/** The session's operator `user`, with the private guilds hidden from them now, as an edit is read and applied. */
async function editScope(db: Queryable, session: LiveStudioSession, user: UserRow): Promise<EditScope> {
  return {
    orgId: session.org_id,
    sourceGuildId: session.source_guild_id,
    sessionId: session.id,
    user,
    hidden: await hiddenGuildsFor(db, session.org_id, user.id),
  };
}

/** The edit request at `seq` of the session's log as it stands now. */
async function loadEditRecord(db: Queryable, sessionId: string, seq: number): Promise<EditRecord> {
  return findEditRecord(await listSessionMessages(db, sessionId), seq);
}

/**
 * The edit request at `seq` of the session's log, read while the caller holds the session's lock,
 * which serialises answers so a request is answered once; StudioConflictError when it is already
 * answered.
 */
async function loadPendingEdit(db: Queryable, sessionId: string, seq: number): Promise<EditRecord> {
  const record = await loadEditRecord(db, sessionId, seq);
  if (editStatus(record) !== "pending") {
    throw new StudioConflictError(`edit request is already ${editStatus(record)}`);
  }
  return record;
}

/**
 * Carries an applied edit past its target: a guild edit into the session's record of its guild, a
 * routine edit onto the guild's routine channel, a file's access onto the files channel of each guild
 * it concerns, and any other edit but an agent's access onto the files channel of its guild.
 */
export async function propagateAppliedEdit(
  deps: EditAnswerDeps,
  session: LiveStudioSession,
  record: EditRecord,
  applied: AppliedEdit,
): Promise<void> {
  if (applied.guild) {
    await updateStudioSession(
      deps.db,
      session.id,
      { source_guild_snapshot: sourceGuildSnapshot(applied.guild) },
      new Date(),
    );
  } else if (applied.routine) {
    await deps.publishRoutinesChanged?.(session.source_guild_id, applied.routine);
  } else if (applied.itemAccess) {
    for (const guildId of applied.itemAccess.guildIds) {
      await deps.publishItemAccessChanged?.(guildId, applied.itemAccess.change);
    }
  } else if (!isAccessTool(record.toolName) && deps.publishFilesChanged) {
    await deps.publishFilesChanged(applied.agentGuildId ?? session.source_guild_id);
  }
}

/** Who answers an edit request: the live session it is in, its user, and the scope they answer in. */
type EditAnswer = { session: LiveStudioSession; user: UserRow; scope: EditScope };

/** Makes the applied request at `seq` pending again. */
async function reopenEdit(db: Queryable, sessionId: string, seq: number): Promise<void> {
  const message = await getConversationMessage(db, "studio", sessionId, seq);
  if (!message) return;
  const {
    edit_status: _status,
    edit_resolved_at: _resolvedAt,
    edit_version: _version,
    resolved_by_user_id: _resolvedBy,
    ...metadata
  } = message.metadata;
  await updateConversationMessage(db, "studio", { session_id: sessionId, seq, payload: message.payload, metadata });
}

/**
 * Moves the notes folder of the agent the request at `seq` renamed, once the rename is committed.
 * When the folder cannot move, the agent's profile is put back, the request is pending again, and
 * the failure is thrown. Putting a Task back is a new Task version, so a request that changed the
 * Task is pending but stale, and the operator asks the coach for a fresh proposal.
 */
async function moveRenamedAgentNotes(
  deps: EditAnswerDeps,
  scope: EditScope,
  seq: number,
  renamed: AgentRename,
): Promise<void> {
  const { agent, change } = renamed;
  try {
    await deps.notes?.renameAgent(agent.org_slug, agent.guild_name, agent.name, change.name);
  } catch (error) {
    await withLockedSession(deps.db, scope.sessionId, async (client) => {
      await undoAgentProfile(client, { ...scope, origin: { sessionId: scope.sessionId, seq } }, renamed);
      await reopenEdit(client, scope.sessionId, seq);
    });
    throw error;
  }
}

/**
 * Applies `record` and marks it applied while `client` holds the session's lock. An edit that reaches
 * past the source guild is written on `client`, under the rights `user` has there now, so its checks,
 * its write, and its mark commit together.
 */
async function applyLocked(
  deps: EditAnswerDeps,
  client: Queryable,
  answer: EditAnswer,
  record: EditRecord,
): Promise<AppliedEdit> {
  const { session, user } = answer;
  const crossGuild = isCrossGuildEdit(record);
  const writes = crossGuild ? { ...deps, db: client, artifacts: { ...deps.artifacts, db: client } } : deps;
  const scope = crossGuild ? await editScope(client, session, user) : answer.scope;
  const applied = await applyEdit(writes, scope, record);
  await markEdit(client, session.id, record, { status: "applied", version: applied.version, userId: user.id });
  return applied;
}

/**
 * What `work` on an edit request gives. When it is refused, a guild focus whose guild `user` no
 * longer sees is cleared before the refusal is thrown. `work` holds its own transaction, so the
 * clear outlives the rollback.
 */
async function clearLostFocusOnRefusal<T>(
  db: Queryable,
  session: StudioSessionRow,
  user: UserRow,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    // Any refusal can come from a guild lost midway, such as a guild not found after the focus was checked.
    if (error instanceof StudioError) {
      await clearLostFocus(db, { orgId: session.org_id, user }, session.id);
    }
    throw error;
  }
}

/** The edit request at `seq` of the session's log as `user` reviews it; StudioUnprocessableError when its source guild is gone. */
export async function viewEditRequest(
  deps: EditDeps,
  session: StudioSessionRow,
  user: UserRow,
  seq: number,
): Promise<StudioEditView> {
  const sourceGuildId = session.source_guild_id;
  if (!sourceGuildId) {
    throw new StudioUnprocessableError("source guild is gone");
  }
  const record = await loadEditRecord(deps.db, session.id, seq);
  const scope = await editScope(deps.db, { ...session, source_guild_id: sourceGuildId }, user);
  return clearLostFocusOnRefusal(deps.db, session, user, () => viewEdit(deps, scope, record));
}

/** Applies the pending edit request at `seq` of a live session's log as `user`, and announces it; the request as it stands after. */
export async function applyEditRequest(
  deps: EditAnswerDeps,
  session: StudioSessionRow,
  user: UserRow,
  seq: number,
): Promise<StudioEditView> {
  assertLive(session);
  const scope = await editScope(deps.db, session, user);
  const outcome = await clearLostFocusOnRefusal(deps.db, session, user, () =>
    withLockedSession(deps.db, session.id, async (client) => {
      const record = await loadPendingEdit(client, session.id, seq);
      return { record, applied: await applyLocked(deps, client, { session, user, scope }, record) };
    }),
  );
  if (outcome.applied.renamedAgent) {
    await moveRenamedAgentNotes(deps, scope, seq, outcome.applied.renamedAgent);
  }
  await propagateAppliedEdit(deps, session, outcome.record, outcome.applied);
  return viewEdit(deps, scope, await loadEditRecord(deps.db, session.id, seq));
}

/** Declines the pending edit request at `seq` of a live session's log as `user`; the request as it stands after. */
export async function declineEditRequest(
  deps: EditDeps,
  session: StudioSessionRow,
  user: UserRow,
  seq: number,
): Promise<StudioEditView> {
  assertLive(session);
  const scope = await editScope(deps.db, session, user);
  await withLockedSession(deps.db, session.id, async (client) => {
    const record = await loadPendingEdit(client, session.id, seq);
    await markEdit(client, session.id, record, { status: "declined", version: null, userId: user.id });
  });
  return viewEdit(deps, scope, await loadEditRecord(deps.db, session.id, seq));
}
