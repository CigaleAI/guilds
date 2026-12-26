// The guild a Studio session is focused on: the messages that record it, the guild it names as the
// operator sees it now, and the checks a guild outside the source guild passes before Studio
// reads or changes anything in it.

import { Type } from "typebox";
import { mergeConversationMessageMetadata, type ConversationMessageRow } from "../db/conversations.js";
import { hiddenGuildsFor, type GuildRow } from "../db/guilds.js";
import type { Queryable } from "../db/pg.js";
import { requireVisibleGuild } from "../guilds/access.js";
import { GuildError } from "../guilds/errors.js";
import { guildRole } from "../guilds/operators.js";
import { keepMatching } from "../lib/decode.js";
import { isJsonObject } from "../lib/json.js";
import type { StudioOperator } from "./actor.js";
import {
  LostGuildFocusError,
  StudioConflictError,
  StudioError,
  StudioNotFoundError,
  StudioUnprocessableError,
} from "./errors.js";
import { withLockedSession } from "./session-lock.js";
import { listSessionMessages } from "./session.js";

export const STUDIO_FOCUS_GUILD_TOOL = "studio_focus_guild";

/** What a `studio_focus_guild` result holds: the guild focused, or null for a cleared focus. */
const FocusResult = Type.Object({ focused_guild_id: Type.Union([Type.String(), Type.Null()]) });

/** The focus a session's log records: the guild, and the seq of the message that moved the focus there; both null before any did. */
export type GuildFocusRecord = { seq: number | null; guildId: string | null };

const UNFOCUSED: GuildFocusRecord = { seq: null, guildId: null };

/** The guild a message's `studio_focus_guild` result focuses, null for a cleared focus; undefined when it is no such result. */
function focusedGuildIdOf({ metadata, payload }: ConversationMessageRow): string | null | undefined {
  if (metadata.tool_name !== STUDIO_FOCUS_GUILD_TOOL || payload.role !== "tool") {
    return undefined;
  }
  const body: unknown = JSON.parse(payload.content);
  return isJsonObject(body) ? keepMatching(FocusResult, body)?.focused_guild_id : undefined;
}

/**
 * The focus `messages` leave the session with. Focusing the guild already focused does not move it;
 * a message marked with a cleared focus does, whatever its own result focused.
 */
export function latestGuildFocus(messages: ConversationMessageRow[]): GuildFocusRecord {
  return messages.reduce((focus, message) => {
    if (message.metadata.guild_focus_cleared) {
      return { seq: message.seq, guildId: null };
    }
    const guildId = focusedGuildIdOf(message);
    return guildId === undefined || guildId === focus.guildId ? focus : { seq: message.seq, guildId };
  }, UNFOCUSED);
}

/** Whose sight of a guild is checked: the user, in their organisation. */
type GuildViewer = Pick<StudioOperator, "orgId" | "user">;

/**
 * The guild of the operator's organisation `guildId` names, seen by them now. A guild that does not
 * exist, sits in another organisation, or is hidden from them is the same StudioNotFoundError.
 */
export async function requireOperatorGuild(db: Queryable, operator: GuildViewer, guildId: string): Promise<GuildRow> {
  try {
    const guild = await requireVisibleGuild(db, guildId, operator.user.id);
    if (guild.org_id === operator.orgId) {
      return guild;
    }
  } catch (error) {
    if (!(error instanceof GuildError)) throw error;
  }
  throw new StudioNotFoundError("guild not found");
}

/** A guild the operator sees and administers now; one they only see is a 403. */
export async function requireOperatorAdministers(
  db: Queryable,
  operator: StudioOperator,
  guildId: string,
): Promise<GuildRow> {
  const guild = await requireOperatorGuild(db, operator, guildId);
  if (guildRole(guild, operator.user.id) !== "admin") {
    throw new StudioError(403, "you do not administer this guild");
  }
  return guild;
}

/** A session's focus as the operator sees it now; `lost` when the guild it names is no longer visible to them. */
export type GuildFocus =
  | { state: "none"; seq: number | null }
  | { state: "lost"; seq: number | null }
  | { state: "focused"; seq: number | null; guild: GuildRow };

/** The session's focus, its guild's visibility checked now. */
export async function loadGuildFocus(db: Queryable, operator: GuildViewer, sessionId: string): Promise<GuildFocus> {
  const { seq, guildId } = latestGuildFocus(await listSessionMessages(db, sessionId));
  if (guildId === null) {
    return { state: "none", seq };
  }
  try {
    return { state: "focused", seq, guild: await requireOperatorGuild(db, operator, guildId) };
  } catch (error) {
    if (!(error instanceof StudioNotFoundError)) throw error;
    return { state: "lost", seq };
  }
}

/**
 * Clears a focus whose guild the operator no longer sees, by marking the session's last message, so
 * seeing the guild again does not bring the focus back. A focus that stands stays.
 */
export async function clearLostFocus(db: Queryable, operator: GuildViewer, sessionId: string): Promise<void> {
  if ((await loadGuildFocus(db, operator, sessionId)).state !== "lost") {
    return;
  }
  await withLockedSession(db, sessionId, async (client) => {
    const { state } = await loadGuildFocus(client, operator, sessionId);
    const last = (await listSessionMessages(client, sessionId)).at(-1);
    if (state === "lost" && last) {
      const metadata = { guild_focus_cleared: true };
      await mergeConversationMessageMetadata(client, "studio", { session_id: sessionId, seq: last.seq, metadata });
    }
  });
}

/** The session's focus when it still stands; a lost one is cleared and refused. */
export async function requireStandingFocus(
  db: Queryable,
  operator: StudioOperator,
  sessionId: string,
): Promise<Exclude<GuildFocus, { state: "lost" }>> {
  const focus = await loadGuildFocus(db, operator, sessionId);
  if (focus.state === "lost") {
    await clearLostFocus(db, operator, sessionId);
    throw new LostGuildFocusError(
      "the focused guild is no longer visible to the operator, so the focus is cleared; call studio_focus_guild with a guild from studio_list_guilds, or with null",
    );
  }
  return focus;
}

/** The focused guild, and the operator placed in it with the guilds hidden from them now. */
export type FocusedGuild = { guild: GuildRow; operator: StudioOperator };

/** The guild the session is focused on; refused when there is none. */
export async function requireFocusedGuild(
  db: Queryable,
  operator: StudioOperator,
  sessionId: string,
): Promise<FocusedGuild> {
  const focus = await requireStandingFocus(db, operator, sessionId);
  if (focus.state === "none") {
    throw new StudioUnprocessableError("no guild is focused; call studio_focus_guild first");
  }
  const hidden = await hiddenGuildsFor(db, operator.orgId, operator.user.id);
  return { guild: focus.guild, operator: { ...operator, sourceGuildId: focus.guild.id, hidden } };
}

/**
 * Refuses an edit proposed under the focus moved at `focusSeq` once the session's focus is another,
 * or its guild is lost: a LostGuildFocusError, which leaves clearing the focus to the caller.
 */
export async function assertFocusUnchanged(
  db: Queryable,
  operator: StudioOperator,
  sessionId: string,
  focusSeq: number | null,
): Promise<void> {
  const focus = await loadGuildFocus(db, operator, sessionId);
  if (focus.state === "lost") {
    throw new LostGuildFocusError("the guild focus changed since this edit was proposed: its guild is no longer visible; ask the coach again");
  }
  if (focus.seq !== focusSeq) {
    throw new StudioConflictError("the guild focus changed since this edit was proposed; ask the coach again");
  }
}
