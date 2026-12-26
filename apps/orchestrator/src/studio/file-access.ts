// Who a note or a file is shared with, as the coach proposes to change it: the files Studio reaches
// from the source guild and from the focused one, the review of the guild rows a request changes, and
// the write once the operator applies it.

import { grantAccess, guildsToAnnounce, type ListedTarget } from "../artifacts/access-lists.js";
import { effectiveAccess } from "../artifacts/access.js";
import { loadEntries } from "../artifacts/grants.js";
import { parseDisplayPath, type ParsedDisplayPath } from "../artifacts/paths.js";
import { loadParsed } from "../artifacts/notes.js";
import { isHiddenItem, rowDisplayPath, type ArtifactStore } from "../artifacts/store.js";
import type { AccessEntry } from "../artifacts/types.js";
import { listAgents } from "../db/agents.js";
import { isInGuildScope, lockItemAccess, type ArtifactMode } from "../db/artifact-access.js";
import { getLiveArtifact, type ArtifactRow } from "../db/artifacts.js";
import { hiddenGuildsFor, lockGuildAuthority, type GuildRow } from "../db/guilds.js";
import type { Queryable } from "../db/pg.js";
import { studioActor, type StudioOperator } from "./actor.js";
import type { EditFileAccessArguments } from "./edit-arguments.js";
import {
  assertBound,
  awaitOperator,
  jsonHash,
  lineDelta,
  requireReason,
  type FileAccessEdit,
  type FileAccessTarget,
  type StudioEditWidget,
} from "./edit-request.js";
import type { AppliedEdit, EditDeps, EditScope } from "./edits.js";
import { StudioConflictError, StudioNotFoundError, StudioUnprocessableError, artifactRefusal } from "./errors.js";
import { requireOperatorAdministers, requireStandingFocus } from "./guild-focus.js";

export const STUDIO_FILE_ACCESS_TOOL = "studio_edit_file_access";

/** The stores a file is found through. */
export type FileReachDeps = { db: Queryable; artifacts: ArtifactStore };

/** A live note or file, and the id and kind its access list goes by. */
export type SharedFile = { row: ArtifactRow; target: ListedTarget };

/** `row` as a note or a file that `operator` reaches from its guild; StudioNotFoundError for anything else, whatever the reason. */
async function requireFileInScope(
  deps: FileReachDeps,
  operators: StudioOperator[],
  row: ArtifactRow | null,
): Promise<SharedFile> {
  if (row && (row.kind === "note" || row.kind === "file")) {
    const target = { kind: row.kind, id: row.id };
    for (const operator of operators) {
      const reached = await isInGuildScope(deps.db, target, operator.sourceGuildId);
      if (reached && !(await isHiddenItem(deps.artifacts, studioActor(operator), row))) {
        return { row, target };
      }
    }
  }
  throw new StudioNotFoundError("file not found");
}

/** A display path as parsed; null when it is malformed. */
function parsedOrNull(displayPath: string): ParsedDisplayPath | null {
  try {
    return parseDisplayPath(displayPath);
  } catch {
    return null;
  }
}

/** The note or file at a display path that one of `operators` reaches from its guild. */
export async function requireFileAt(
  deps: FileReachDeps,
  operators: StudioOperator[],
  displayPath: string,
): Promise<SharedFile> {
  const parsed = parsedOrNull(displayPath);
  const named = parsed?.kind === "artifact" && parsed.agentId === null && operators.some((item) => item.orgId === parsed.orgId);
  return requireFileInScope(deps, operators, named ? await loadParsed(deps.artifacts, parsed) : null);
}

/** The operator in the source guild and, when one is focused, in the focused guild, with the guilds hidden from them now. */
export async function fileReachOperators(db: Queryable, scope: StudioOperator, sessionId: string): Promise<StudioOperator[]> {
  const focus = await requireStandingFocus(db, scope, sessionId);
  const source = { ...scope, hidden: await hiddenGuildsFor(db, scope.orgId, scope.user.id) };
  return focus.state === "focused" ? [source, { ...source, sourceGuildId: focus.guild.id }] : [source];
}

/** A file's access list without the guilds hidden from the operator, and the hash that binds it to the file's version. */
export type FileAccessState = { entries: AccessEntry[]; revision: string };

/** The access list of `file` as `operator` sees it. */
export async function loadFileAccess(db: Queryable, operator: StudioOperator, file: SharedFile): Promise<FileAccessState> {
  const entries = await loadEntries(db, studioActor(operator), file.target);
  return { entries, revision: accessHash(file, entries) };
}

function accessHash({ row, target }: SharedFile, entries: AccessEntry[]): string {
  const rows = entries.map(({ type, id, mode }) => `${type}:${id}:${mode}`).sort();
  return jsonHash(["file_access", target.kind, target.id, row.version, rows]);
}

/** The mode a request leaves one guild's row at; null removes the row. */
type GuildShare = { guild: GuildRow; mode: ArtifactMode | null };

/**
 * The rows a request changes, each guild's authority checked now. A guild the operator does not see
 * is not found, and one they do not administer is refused.
 */
async function requestedShares(db: Queryable, scope: EditScope, args: EditFileAccessArguments): Promise<GuildShare[]> {
  const ids = args.changes.map((change) => change.guild_id);
  if (new Set(ids).size !== ids.length) {
    throw new StudioUnprocessableError("changes names a guild twice");
  }
  const shares: GuildShare[] = [];
  for (const { guild_id: guildId, mode = "read" } of args.changes) {
    const guild = await requireOperatorAdministers(db, scope, guildId);
    shares.push({ guild, mode: mode === "none" ? null : mode });
  }
  return shares;
}

/** The access list once each share is written. */
function entriesAfter(entries: AccessEntry[], shares: GuildShare[]): AccessEntry[] {
  const changed = new Set(shares.map(({ guild }) => guild.id));
  return [
    ...entries.filter((entry) => entry.type !== "guild" || !changed.has(entry.id)),
    ...shares.flatMap(({ guild, mode }): AccessEntry[] =>
      mode === null
        ? []
        : [{ type: "guild", id: guild.id, mode, name: guild.name, guild_id: guild.id, guild_name: guild.name }],
    ),
  ];
}

/** Refuses a change that lowers the home guild's row, takes the last row that writes, or leaves a file with no home on no list the operator sees. */
function assertStaysManaged(file: SharedFile, before: AccessEntry[], after: AccessEntry[]): void {
  const homeId = file.row.origin_guild_id;
  const homeMode = (entries: AccessEntry[]) => entries.find((entry) => entry.type === "guild" && entry.id === homeId)?.mode;
  const [held, left] = [homeMode(before), homeMode(after)];
  if (held !== undefined && left !== "write" && left !== held) {
    throw new StudioUnprocessableError("the file's home guild owns it; its access cannot be lowered or removed");
  }
  const writes = (entries: AccessEntry[]) => entries.some((entry) => entry.mode === "write");
  if ((writes(before) && !writes(after)) || (homeId === null && !after.length)) {
    throw new StudioUnprocessableError("the change would leave the file with no one able to manage it");
  }
}

/** The access list as the operator reads it in a diff, one line per row, in an order a change does not move. */
function renderAccess(displayPath: string, entries: AccessEntry[]): string {
  const lines = entries.map((entry) => {
    const place = entry.type === "agent" && entry.guild_name ? ` of ${entry.guild_name}` : "";
    return `- ${entry.type} ${entry.name}${place} (${entry.id}): ${entry.mode}`;
  });
  return [`${displayPath} · access`, "", ...(lines.length ? lines.sort() : ["- no one"])].join("\n");
}

const REACH_WORDS: Record<ArtifactMode, string> = { read: "read", write: "read and write" };

/** Who in one guild gains or loses access. */
async function shareEffects(db: Queryable, guild: GuildRow, before: AccessEntry[], after: AccessEntry[]): Promise<string[]> {
  const reader = { guildId: guild.id, agentId: null };
  const [had, has] = [effectiveAccess(before, reader), effectiveAccess(after, reader)];
  const agents = await listAgents(db, guild.id);
  const ownRows = new Map(after.flatMap((entry) => (entry.type === "agent" ? [[entry.id, entry.mode] as const] : [])));
  const following = agents.filter((agent) => !ownRows.has(agent.id)).map((agent) => agent.name);
  const who = `${guild.name} (${guild.id})${following.length ? `: ${following.join(", ")}` : ", which has no agent the change reaches"}`;
  const change =
    had === has
      ? `Changes nothing for ${who}; the organisation's row gives the same access.`
      : has === null
        ? `Loses access: ${who}.`
        : `Can ${REACH_WORDS[has]}${had === "write" ? " only" : ""}: ${who}.`;
  const kept = agents
    .filter((agent) => ownRows.has(agent.id))
    .map((agent) => `${agent.name} of ${guild.name} keeps its own row: ${ownRows.get(agent.id)}.`);
  return [change, ...kept];
}

/** A sharing request checked against the live list: the list before and after, who gains and loses, and the rows it writes. */
type FileAccessReview = {
  title: string;
  target: FileAccessTarget;
  baseHash: string;
  proposedHash: string;
  live: string;
  proposed: string;
  effects: string[];
  /** Whether applying gives a guild access it does not have today. */
  widens: boolean;
  shares: GuildShare[];
};

const MODE_RANK = { read: 1, write: 2 } as const;

/** Whether one of the shares gives its guild more than it has. */
function givesMore(shares: GuildShare[], before: AccessEntry[], after: AccessEntry[]): boolean {
  const rank = (entries: AccessEntry[], guildId: string) => {
    const mode = effectiveAccess(entries, { guildId, agentId: null });
    return mode === null ? 0 : MODE_RANK[mode];
  };
  return shares.some(({ guild }) => rank(after, guild.id) > rank(before, guild.id));
}

/** Reviews a sharing request against the live file, under the operator's rights now. */
export async function reviewFileAccess(
  deps: EditDeps,
  scope: EditScope,
  args: EditFileAccessArguments,
): Promise<FileAccessReview> {
  const operators = await fileReachOperators(deps.db, scope, scope.sessionId);
  const found = await getLiveArtifact(deps.db, scope.orgId, { id: args.file_id, kind: args.kind });
  const file = await requireFileInScope(deps, operators, found);
  const shares = await requestedShares(deps.db, scope, args);
  const { entries, revision } = await loadFileAccess(deps.db, operators[0] ?? scope, file);
  const after = entriesAfter(entries, shares);
  if (accessHash(file, after) === revision) {
    throw new StudioUnprocessableError("the file's access already matches this proposal; nothing to change");
  }
  assertStaysManaged(file, entries, after);
  const displayPath = rowDisplayPath(file.row);
  const effects = ["Only this file's access list changes; its text is not copied."];
  for (const { guild } of shares) {
    effects.push(...(await shareEffects(deps.db, guild, entries, after)));
  }
  return {
    title: `Share ${file.row.title || file.row.key}`,
    target: { file_id: file.row.id, file_kind: file.target.kind, display_path: displayPath, title: file.row.title },
    baseHash: revision,
    proposedHash: accessHash(file, after),
    live: renderAccess(displayPath, entries),
    proposed: renderAccess(displayPath, after),
    effects,
    widens: givesMore(shares, entries, after),
    shares,
  };
}

/** The card a sharing request pauses the turn on, bound to the focus it is made under. */
export async function fileAccessEditRequest(
  deps: EditDeps,
  scope: EditScope,
  args: EditFileAccessArguments,
): Promise<StudioEditWidget> {
  const reason = requireReason(args.reason);
  const focus = await requireStandingFocus(deps.db, scope, scope.sessionId);
  const review = await reviewFileAccess(deps, scope, args);
  if (args.base_revision !== review.baseHash) {
    throw new StudioConflictError("base_revision is stale; read the access again with studio_get_file_access and rebuild the edit");
  }
  return awaitOperator(review.title, reason, {
    kind: "file_access",
    target: review.target,
    focus_seq: focus.seq,
    base_hash: review.baseHash,
    proposed_hash: review.proposedHash,
    lines: lineDelta(review.live, review.proposed),
    effects: review.effects,
    widens: review.widens,
  });
}

/**
 * Writes a sharing request in the transaction `deps` runs on: the guilds, the operator's roles on
 * them, and the file's list are locked before the request is reviewed again. Only the rows of the
 * guilds it names change.
 */
export async function applyFileAccess(
  deps: EditDeps,
  scope: EditScope,
  edit: FileAccessEdit,
  args: EditFileAccessArguments,
): Promise<AppliedEdit> {
  const target = { kind: edit.target.file_kind, id: edit.target.file_id };
  const home = (await getLiveArtifact(deps.db, scope.orgId, target))?.origin_guild_id ?? null;
  const guildIds = [...args.changes.map((change) => change.guild_id), ...(home === null ? [] : [home])];
  await lockGuildAuthority(deps.db, scope.user.id, guildIds);
  await lockItemAccess(deps.db, target);
  const review = await reviewFileAccess(deps, scope, args);
  assertBound(review, edit, "file or its access");
  const before = await guildsToAnnounce(deps.artifacts, scope.orgId, target);
  try {
    for (const { guild, mode } of review.shares) {
      await grantAccess(deps.artifacts, studioActor(scope), target, { type: "guild", id: guild.id, mode });
    }
  } catch (error) {
    throw artifactRefusal(error);
  }
  const after = await guildsToAnnounce(deps.artifacts, scope.orgId, target);
  return {
    version: null,
    itemAccess: {
      guildIds: [...new Set([...before, ...after])],
      change: { kind: target.kind, displayPath: review.target.display_path },
    },
  };
}
