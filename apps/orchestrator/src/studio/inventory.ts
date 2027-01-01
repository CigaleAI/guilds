// The Studio inventory: each agent of the source guild as the roster lists it.

import { collectPromptEmbeds } from "../artifacts/embeds.js";
import type { Queryable } from "../db/pg.js";
import { studioInventory, type StudioInventoryRow, type StudioSessionRow } from "../db/studio.js";
import { assertLive } from "./session.js";
import { hydrateStudioMember, type RosterAgent, type StudioMemberHydration } from "./system.js";

/** An agent as the Studio inventory lists it: its roster header's fields, its avatar, excerpt, and latest run. */
export type StudioInventoryItem = Omit<RosterAgent, "latest_run"> & {
  avatar_shape: string;
  avatar_color: string;
  scripting: boolean;
  prompt_excerpt: StudioMemberHydration["prompt_excerpt"];
  prompt_excerpt_truncated: StudioMemberHydration["prompt_excerpt_truncated"];
  prompt_updated_at: string;
  paused_count: number;
  latest_run: {
    id: string;
    kind: StudioInventoryRow["latest_run_kind"];
    status: StudioInventoryRow["latest_run_status"];
    at: StudioInventoryRow["latest_run_at"];
    agent_prompt_hash: StudioInventoryRow["latest_prompt_hash"];
  } | null;
  draft_status: StudioInventoryRow["draft_status"];
};

/** One roster row as the Studio inventory lists it, with the warnings an operator acts on. */
export function inventoryItem(row: StudioInventoryRow): StudioInventoryItem {
  const content = row.prompt_content;
  const member = hydrateStudioMember(row);
  const warnings: string[] = [];
  if (!content.trim()) warnings.push("empty_prompt");
  if (row.latest_run_errors?.length) warnings.push("generation_errors");
  if (row.draft_id && row.draft_base_version !== row.prompt_version) {
    warnings.push("stale_draft");
  }
  return {
    id: row.id,
    name: row.name,
    focus: row.focus,
    avatar_shape: row.avatar_shape,
    avatar_color: row.avatar_color,
    scripting: row.config.scripting,
    prompt_version: row.prompt_version,
    prompt_hash: row.prompt_hash,
    prompt_excerpt: member.prompt_excerpt,
    prompt_excerpt_truncated: member.prompt_excerpt_truncated,
    has_embeds: collectPromptEmbeds(content).length > 0,
    prompt_updated_at: row.prompt_updated_at,
    routine_count: row.routine_count,
    paused_count: row.paused_count,
    latest_run: row.latest_run_id
      ? {
          id: row.latest_run_id,
          kind: row.latest_run_kind,
          status: row.latest_run_status,
          at: row.latest_run_at,
          agent_prompt_hash: row.latest_prompt_hash,
        }
      : null,
    draft_id: row.draft_id,
    draft_status: row.draft_status,
    warnings,
  };
}

/** The guild's agents as the Studio inventory lists them, outside any session. */
export async function listGuildInventory(db: Queryable, guildId: string): Promise<StudioInventoryItem[]> {
  return (await studioInventory(db, guildId, null)).map((row) => inventoryItem(row));
}

/** The agents of a live session's guild as the Studio inventory lists them, each with its open draft in the session. */
export async function listSessionInventory(db: Queryable, session: StudioSessionRow): Promise<StudioInventoryItem[]> {
  assertLive(session);
  return (await studioInventory(db, session.source_guild_id, session.id)).map((row) => inventoryItem(row));
}
