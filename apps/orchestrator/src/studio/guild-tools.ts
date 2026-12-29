// The Studio tools for guilds: the source guild's public history, about, and description, the
// organisation's guilds, and a proposed change to the source guild's text.

import { Type, type Static } from "typebox";
import { listGroupMessages } from "../db/group-chat.js";
import { listGuildsForUser } from "../db/guilds.js";
import { guildRole } from "../guilds/operators.js";
import { ABOUT_MAX, DESCRIPTION_MAX, type GuildOperatorRole } from "../guilds/validation.js";
import { studioTool } from "./arguments.js";
import { EditGuildArguments } from "./edit-arguments.js";
import { STUDIO_DEFAULT_LIMIT, STUDIO_GROUP_LIST_MAX, STUDIO_TOTAL_RETURNED_BYTES } from "./constants.js";
import { editRequest, loadGuildBase } from "./edits.js";
import { StudioUnprocessableError } from "./errors.js";
import { clampLimit, cursorOffset, truncatePayload } from "./paging.js";
import { editScope } from "./source-guild.js";
import { wrapEvidence } from "./system.js";
import type { StudioTool } from "./tools.js";

const ListGroupMessagesArguments = Type.Object({
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer()),
  author_type: Type.Optional(Type.String()),
  author_handle: Type.Optional(Type.String()),
});
type ListGroupMessagesArguments = Static<typeof ListGroupMessagesArguments>;

export const studioListGroupMessages: StudioTool = studioTool({
  name: "studio_list_group_messages",
  description: "Inspect bounded public guild history.",
  parameters: ListGroupMessagesArguments,
  async run(deps, call, input: ListGroupMessagesArguments) {
    const limit = clampLimit(input.limit, STUDIO_DEFAULT_LIMIT, STUDIO_GROUP_LIST_MAX);
    const offset = cursorOffset(input.cursor);
    const { author_type: authorType, author_handle: authorHandle } = input;
    let rows = await listGroupMessages(deps.db, call.sourceGuildId);
    if (authorType) {
      rows = rows.filter((row) => row.author_type === authorType);
    }
    if (authorHandle) {
      rows = rows.filter((row) => row.author_agent_id === authorHandle || row.author_name === authorHandle);
    }
    const slice = rows.slice(offset, offset + limit);
    return {
      messages: slice.map((row) => ({
        seq: row.seq,
        author_type: row.author_type,
        author_name: row.author_name,
        author_agent_id: row.author_agent_id,
        reply_to_seq: row.reply_to_seq,
        created_at: row.created_at,
        content: wrapEvidence({
          source: "group_message",
          coordinates: { seq: row.seq },
          body: row.content,
        }),
      })),
      next_cursor: offset + slice.length < rows.length ? String(offset + slice.length) : null,
    };
  },
});

export const studioGetGuild: StudioTool = studioTool({
  name: "studio_get_guild",
  description:
    "Read the source guild's live about (short, one line) and description (long) in full. The system message holds the text from session start, capped; this tool returns the current text.",
  parameters: Type.Object({}),
  async run(deps, call) {
    const base = await loadGuildBase(deps, editScope(call));
    if (base.kind !== "guild") {
      throw new StudioUnprocessableError("source guild not found");
    }
    return {
      guild_id: base.guildId,
      name: base.guildName,
      ownership: "operator-owned",
      editable: true,
      about_max_chars: ABOUT_MAX,
      description_max_chars: DESCRIPTION_MAX,
      about: wrapEvidence({ source: "guild_about", coordinates: { guild_id: base.guildId }, body: base.text.about }),
      description: wrapEvidence({
        source: "guild_description",
        coordinates: { guild_id: base.guildId },
        body: base.text.description,
      }),
    };
  },
});

/**
 * A guild of the organisation as studio_list_guilds lists it: its id, whether it is the source guild,
 * the operator's role on it (`viewer` for one they see without operating it), and its name, about and
 * description as evidence.
 */
type GuildListing = {
  guild_id: string;
  source: boolean;
  operator_role: GuildOperatorRole | "viewer";
  name: string;
  about: string;
  description: string;
};

const ListGuildsArguments = Type.Object({
  cursor: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer()),
});
type ListGuildsArguments = Static<typeof ListGuildsArguments>;

export const studioListGuilds: StudioTool = studioTool({
  name: "studio_list_guilds",
  description:
    "List the organisation's guilds the operator can see, the source guild included: each one's id, name, about (short), description (long), and the operator's role on it. Edits outside the source guild need the role admin. Read another guild's agents, notes, and files after studio_focus_guild; its tables stay out of reach.",
  parameters: ListGuildsArguments,
  async run(deps, call, input: ListGuildsArguments) {
    const limit = clampLimit(input.limit, STUDIO_DEFAULT_LIMIT, STUDIO_GROUP_LIST_MAX);
    const offset = cursorOffset(input.cursor);
    const visible = await listGuildsForUser(deps.db, call.orgId, call.user.id);
    // A page ends at the limit or where the next guild would pass the byte cap.
    const guilds: GuildListing[] = [];
    let bytes = 0;
    for (const row of visible.slice(offset, offset + limit)) {
      const item: GuildListing = {
        guild_id: row.id,
        source: row.id === call.sourceGuildId,
        operator_role: guildRole(row, call.user.id) ?? "viewer",
        name: wrapEvidence({ source: "guild_name", coordinates: { guild_id: row.id }, body: row.name }),
        about: wrapEvidence({ source: "guild_about", coordinates: { guild_id: row.id }, body: row.about }),
        description: wrapEvidence({
          source: "guild_description",
          coordinates: { guild_id: row.id },
          body: row.description,
        }),
      };
      const size = Buffer.byteLength(JSON.stringify(item), "utf8");
      if (guilds.length && bytes + size > STUDIO_TOTAL_RETURNED_BYTES / 2) break;
      guilds.push(item);
      bytes += size;
    }
    const next = offset + guilds.length;
    return truncatePayload({
      guilds,
      next_cursor: next < visible.length ? String(next) : null,
    });
  },
});

export const studioEditGuild: StudioTool = studioTool({
  name: "studio_edit_guild",
  description:
    `Propose new text for the source guild's about (short, at most ${ABOUT_MAX} characters), description (long, at most ${DESCRIPTION_MAX} characters), or both. A field left out keeps its live text. Nothing is written: the turn pauses and the operator applies or declines. Read the live text with studio_get_guild first.`,
  parameters: EditGuildArguments,
  async run(deps, call, input: EditGuildArguments) {
    const base = await loadGuildBase(deps, editScope(call));
    return editRequest(base, input, null);
  },
});
