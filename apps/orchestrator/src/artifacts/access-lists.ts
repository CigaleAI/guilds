import { listAccessEntries, lockItemAccess } from "../db/artifact-access.js";
import { listReachedArtifacts, type ListedKind } from "../db/artifact-lists.js";
import { getLiveArtifact } from "../db/artifacts.js";
import { recordConfigChange } from "../db/config-changes.js";
import { getGuild, listGuilds } from "../db/guilds.js";
import { withTransaction } from "../db/pg.js";
import {
  type AccessRaise,
  accessRaises,
  diffGrants,
  grantKey,
  parseGrants,
  subjectAt,
  type SubjectEntry,
} from "./access.js";
import { accessibleCollections, assertOperator, collectionView, loadCollectionById } from "./collections.js";
import { ArtifactError } from "./errors.js";
import {
  accessChange,
  type AccessItem,
  type AccessRowChange,
  collectionAccessItem,
  loadEntries,
  removeGrants,
  requireSubject,
  setAccessRow,
  subjectLabel,
  writeGrants,
} from "./grants.js";
import { isHiddenItem, type ArtifactStore, type ReachedNote, type ReachedTable, rowDisplayPath } from "./store.js";
import type { AccessMode } from "../db/schema/index.js";
import {
  type AccessEntry,
  type AccessList,
  type AccessTarget,
  type AgentAccessMode,
  type ArtifactActor,
} from "./types.js";

/** The note, file, or live collection an access call names, or a 404. */
async function requireTarget(store: ArtifactStore, actor: ArtifactActor, target: AccessTarget): Promise<AccessItem> {
  if (target.kind === "collection") {
    const collection = await loadCollectionById(store, actor, target.id);
    if (!collection) {
      throw new ArtifactError("unknown collection", 404);
    }
    return collectionAccessItem(collection);
  }
  const row = await getLiveArtifact(store.db, actor.orgId, { id: target.id, kind: target.kind });
  if (!row || (await isHiddenItem(store, actor, row))) {
    throw new ArtifactError(`${target.kind} not found`, 404);
  }
  return { target, orgId: row.org_id, guildId: null, label: `the ${target.kind} ${rowDisplayPath(row)}` };
}

/** An item's access list, without the subjects of guilds the actor cannot see. */
export async function listAccess(store: ArtifactStore, actor: ArtifactActor, target: AccessTarget): Promise<AccessEntry[]> {
  return (await accessList(store, actor, target)).subjects;
}

/** An item's access list. */
export async function accessList(store: ArtifactStore, actor: ArtifactActor, target: AccessTarget): Promise<AccessList> {
  assertOperator(actor);
  await requireTarget(store, actor, target);
  return { subjects: await loadEntries(store.db, actor, target) };
}

/**
 * Replaces an item's access list with `subjects`, the full list, and logs
 * one change per subject whose row changes. The rows of subjects in guilds
 * the actor cannot see stay as they are. Only the subjects whose row is
 * written must exist, so a row whose subject is gone can still be removed.
 */
export async function replaceAccess(
  store: ArtifactStore,
  actor: ArtifactActor,
  target: AccessTarget,
  subjects: SubjectEntry[],
): Promise<AccessList> {
  assertOperator(actor);
  const item = await requireTarget(store, actor, target);
  const wanted = parseGrants(subjects);
  return withTransaction(store.db, async (client) => {
    await lockItemAccess(client, target);
    const before = await loadEntries(client, actor, target);
    const names = new Map(before.map((entry) => [grantKey(entry), subjectLabel(entry.type, entry.name)]));
    const { upserts, removals } = diffGrants(before, wanted);
    for (const grant of upserts) {
      const where = subjectAt(wanted.indexOf(grant));
      names.set(
        grantKey(grant),
        subjectLabel(grant.type, await requireSubject(client, actor, grant, where)),
      );
    }
    const known = new Set(before.map(grantKey));
    await writeGrants(client, actor, target, upserts);
    await removeGrants(client, target, removals);
    const changes = [
      ...upserts.map((grant) => accessChange(item, names.get(grantKey(grant)) ?? grant.id, grant.mode, known.has(grantKey(grant)))),
      ...removals.map((grant) => accessChange(item, names.get(grantKey(grant)) ?? grant.id, null, true)),
    ];
    for (const change of changes) {
      await recordConfigChange(client, actor, change);
    }
    return { subjects: await loadEntries(client, actor, target) };
  });
}

/** A note or a file an access list belongs to. */
export type ListedTarget = { kind: ListedKind; id: string };

/**
 * The guilds of the organisation `orgId` whose scope an item is in, from every row of its access
 * list, each once: every guild when the list has an organisation row, else the guilds a guild row
 * or one of a guild's agents' rows names.
 */
async function guildsOnList(store: ArtifactStore, orgId: string, target: ListedTarget): Promise<string[]> {
  const entries = await listAccessEntries(store.db, target);
  if (entries.some((entry) => entry.type === "org")) {
    return (await listGuilds(store.db, orgId)).map((guild) => guild.id);
  }
  return [...new Set(entries.flatMap((entry) => (entry.guild_id === null ? [] : [entry.guild_id])))];
}

/**
 * The guilds to tell of a change to a live note or file of the organisation `orgId`, each once,
 * whoever makes it: the private guild it is homed in alone, so its name reaches no other guild's
 * listeners; else its home guild, then the guilds whose scope it is in (`guildsOnList`). None when
 * it is not live.
 */
export async function guildsToAnnounce(store: ArtifactStore, orgId: string, target: ListedTarget): Promise<string[]> {
  const row = await getLiveArtifact(store.db, orgId, target);
  if (!row) {
    return [];
  }
  if (row.origin_guild_id === null) {
    return guildsOnList(store, orgId, target);
  }
  if ((await getGuild(store.db, row.origin_guild_id))?.visibility === "private") {
    return [row.origin_guild_id];
  }
  return [...new Set([row.origin_guild_id, ...(await guildsOnList(store, orgId, target))])];
}

/** A note's or a file's access list that changed, for the listeners of the guilds whose pages list it: its kind and display path. */
export type ItemAccessChange = { kind: ListedKind; displayPath: string };

/** What an operator's access writes run with: the artifact store, and the announcement of a note's or a file's change. */
export type ItemAccessWriteDeps = {
  store: ArtifactStore;
  /** Tells a guild that the access list of a note or a file its page lists changed; absent on a box with no guild stream. */
  publishItemAccessChanged?: (guildId: string, change: ItemAccessChange) => Promise<void>;
};

/**
 * Replaces an item's access list as `replaceAccess` does. For a note or a file, it then tells each
 * guild `guildsToAnnounce` names before the change or after it that the list changed.
 */
export async function replaceAndAnnounceItemAccess(
  deps: ItemAccessWriteDeps,
  actor: ArtifactActor,
  target: AccessTarget,
  subjects: SubjectEntry[],
): Promise<AccessList> {
  if (target.kind === "collection") {
    return replaceAccess(deps.store, actor, target, subjects);
  }
  const item = { kind: target.kind, id: target.id };
  const before = await guildsToAnnounce(deps.store, actor.orgId, item);
  const replaced = await replaceAccess(deps.store, actor, target, subjects);
  const row = await getLiveArtifact(deps.store.db, actor.orgId, item);
  if (!row) {
    return replaced;
  }
  const change = { kind: target.kind, displayPath: rowDisplayPath(row) };
  for (const guildId of new Set([...before, ...(await guildsToAnnounce(deps.store, actor.orgId, item))])) {
    await deps.publishItemAccessChanged?.(guildId, change);
  }
  return replaced;
}

/** Sets one subject's row on an item as the operator through `setAccessRow`, in a transaction of its own. */
export async function grantAccess(
  store: ArtifactStore,
  actor: ArtifactActor,
  target: AccessTarget,
  row: AccessRowChange,
): Promise<void> {
  assertOperator(actor);
  const item = await requireTarget(store, actor, target);
  await withTransaction(store.db, (client) => setAccessRow(client, actor, item, row));
}

/** A guild or an agent whose reach is read, with the guild it sits in (the guild itself for a guild). */
export type ReachSubject = { type: "guild" | "agent"; id: string; guildId: string };

/**
 * What a guild or an agent reaches: the notes and tables its rows give it,
 * with the mode it ends up with. A guild reaches what its own and its
 * organisation's rows give.
 */
export async function reachOf(
  store: ArtifactStore,
  actor: ArtifactActor,
  subject: ReachSubject,
): Promise<{ notes: ReachedNote[]; tables: ReachedTable[] }> {
  assertOperator(actor);
  const reacher: ArtifactActor = {
    ...actor,
    operator: false,
    guildId: subject.guildId,
    agentId: subject.type === "agent" ? subject.id : null,
  };
  return { notes: await reachedNotes(store, actor, reacher), tables: await reachedTables(store, actor, reacher) };
}

/** The live notes `reacher` reads, without those of guilds `actor` cannot see. */
async function reachedNotes(store: ArtifactStore, actor: ArtifactActor, reacher: ArtifactActor): Promise<ReachedNote[]> {
  return (await listReachedArtifacts(store.db, actor, reacher, "note")).map((row) => ({
    id: row.id,
    display_path: rowDisplayPath(row),
    title: row.title ?? row.key,
    mode: row.access,
  }));
}

/** The live tables `reacher` reads, without those of guilds `actor` cannot see. */
async function reachedTables(store: ArtifactStore, actor: ArtifactActor, reacher: ArtifactActor): Promise<ReachedTable[]> {
  const visible = new Set((await accessibleCollections(store, actor)).map((item) => item.row.id));
  return (await accessibleCollections(store, reacher))
    .filter((item) => visible.has(item.row.id))
    .map((item) => {
      const view = collectionView(item.row, item.mode);
      return {
        id: view.id,
        name: view.name,
        purpose: view.purpose,
        display_path: view.display_path,
        scope: view.scope,
        guild: view.guild,
        mode: item.mode,
      };
    });
}

/**
 * The rows of an item's access list that reach one guild: its own row, its agents' rows, and
 * the organisation's row. A null mode means the list has no such row.
 */
export type GuildAccess = { guild: AccessMode | null; org: AccessMode | null; agents: Map<string, AgentAccessMode> };

/** The modes a proposal gives a guild's row: `none` removes the row. */
export const GUILD_ROW_MODES = ["read", "write", "none"] as const;
export type GuildRowMode = (typeof GUILD_ROW_MODES)[number];

/** The modes a proposal gives an agent's row: `none` shuts the agent out, `inherit` removes the row so the agent takes its guild's mode. */
export const AGENT_ROW_MODES = ["read", "write", "none", "inherit"] as const;
export type AgentRowMode = (typeof AGENT_ROW_MODES)[number];

export function isGuildRowMode(value: unknown): value is GuildRowMode {
  return GUILD_ROW_MODES.some((mode) => mode === value);
}

export function isAgentRowMode(value: unknown): value is AgentRowMode {
  return AGENT_ROW_MODES.some((mode) => mode === value);
}

/** The rows a proposal names among those that reach a guild: the guild's own, null to leave it, and some of its agents'. */
export type GuildAccessProposal = { guild: GuildRowMode | null; agents: Array<{ id: string; mode: AgentRowMode }> };

/** The rows that reach a guild once a proposal is applied, and the row changes that get them there. */
export type GuildAccessPlan = { access: GuildAccess; rowChanges: AccessRowChange[] };

/**
 * What a proposal does to the rows that reach guild `guildId`: only the subjects it names change,
 * and a subject's row changes only when its mode differs from `base`. The organisation's row stays.
 */
export function planGuildAccess(base: GuildAccess, guildId: string, proposal: GuildAccessProposal): GuildAccessPlan {
  const access: GuildAccess = { guild: base.guild, org: base.org, agents: new Map(base.agents) };
  const rowChanges: AccessRowChange[] = [];
  if (proposal.guild !== null) {
    const mode = proposal.guild === "none" ? null : proposal.guild;
    if (mode !== access.guild) {
      access.guild = mode;
      rowChanges.push({ type: "guild", id: guildId, mode });
    }
  }
  for (const agent of proposal.agents) {
    const mode = agent.mode === "inherit" ? null : agent.mode;
    if (mode === (access.agents.get(agent.id) ?? null)) {
      continue;
    }
    if (mode === null) access.agents.delete(agent.id);
    else access.agents.set(agent.id, mode);
    rowChanges.push({ type: "agent", id: agent.id, mode });
  }
  return { access, rowChanges };
}

/** Raises an item's access list as the operator to what `raise` names, writing only the rows `accessRaises` gives. */
export async function raiseAccess(store: ArtifactStore, actor: ArtifactActor, target: AccessTarget, raise: AccessRaise): Promise<void> {
  await withTransaction(store.db, async (client) => {
    await lockItemAccess(client, target);
    const locked = { ...store, db: client };
    const entries = await listAccess(locked, actor, target);
    for (const grant of accessRaises(entries, raise)) {
      await grantAccess(locked, actor, target, grant);
    }
  });
}
