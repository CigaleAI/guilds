// The edits that reach past the source guild: which they are, and their review and write, each refused
// once the guild focus they were proposed under changed.

import { STUDIO_AGENT_PROFILE_TOOL, applyAgentProfile, reviewAgentProfile } from "./agent-profiles.js";
import type { RecordedEdit } from "./edit-request.js";
import type { AppliedEdit, EditDeps, EditScope } from "./edits.js";
import { STUDIO_FILE_ACCESS_TOOL, applyFileAccess, reviewFileAccess } from "./file-access.js";
import { assertFocusUnchanged } from "./guild-focus.js";

export const STUDIO_CROSS_GUILD_EDIT_TOOLS = [STUDIO_FILE_ACCESS_TOOL, STUDIO_AGENT_PROFILE_TOOL] as const;

export type CrossGuildEdit = Extract<RecordedEdit, { kind: "file_access" | "agent_profile" }>;

export function isCrossGuildEdit(recorded: RecordedEdit): recorded is CrossGuildEdit {
  return recorded.kind === "file_access" || recorded.kind === "agent_profile";
}

/** The target before and after as text, what applying does, and the hash of what the review read. */
export type CrossGuildReview = { live: string; proposed: string; effects: string[]; baseHash: string };

export async function reviewCrossGuildEdit(
  deps: EditDeps,
  scope: EditScope,
  recorded: CrossGuildEdit,
): Promise<CrossGuildReview> {
  await assertFocusUnchanged(deps.db, scope, scope.sessionId, recorded.edit.focus_seq);
  return recorded.kind === "file_access"
    ? reviewFileAccess(deps, scope, recorded.args)
    : reviewAgentProfile(deps, scope, recorded.args);
}

/** Writes a reviewed edit on `deps.db`, the client of the transaction that holds the session's lock, so no focus moves under it. */
export async function applyCrossGuildEdit(
  deps: EditDeps,
  scope: EditScope,
  recorded: CrossGuildEdit,
): Promise<AppliedEdit> {
  await assertFocusUnchanged(deps.db, scope, scope.sessionId, recorded.edit.focus_seq);
  return recorded.kind === "file_access"
    ? applyFileAccess(deps, scope, recorded.edit, recorded.args)
    : applyAgentProfile(deps, scope, recorded.edit, recorded.args);
}
