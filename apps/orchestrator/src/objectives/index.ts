import {
  insertObjectiveActivity,
  linkObjectiveRun,
  listObjectiveActivity,
  listObjectiveMessages,
  listObjectiveRuns,
  listRunObjectives,
  type NewObjectiveActivity,
  type ObjectiveActivityRow,
} from "../db/objective-activity.js";
import {
  countActiveObjectives,
  deleteBriefEntry,
  getObjective,
  groupMessageExists,
  insertBriefEntry,
  insertObjective,
  insertSpecRevision,
  pruneSpecRevisions,
  listBriefEntries,
  listObjectives,
  listObjectivesByIds,
  listSpecRevisions,
  lockObjective,
  lockWaitedRequest,
  updateBriefEntryText,
  updateObjective,
  type ObjectiveKey,
  type ObjectiveRow,
  type ObjectiveWriter,
  type WaitedRequestRow,
} from "../db/objectives.js";
import { insertUserGroupMessage, lockGuildChat, type GroupMessageRow, type NewUserGroupMessage } from "../db/group-chat.js";
import { bindQuery, bindTransaction, type Queryable, type Transaction } from "../db/pg.js";
import type { ObjectivesChanged } from "../groupchat/index.js";
import type { ObjectiveActivityValues } from "../db/schema/index.js";
import { newId } from "../lib/ids.js";
import {
  assertWaitable,
  planBrief,
  planUpdate,
  replacePassage,
  specHash,
  type ObjectiveAgent,
  type ObjectiveOperator,
  type BriefChange,
  type ObjectiveUpdate,
} from "./changes.js";
import { ObjectiveError } from "./errors.js";
import { OBJECTIVE_LIMITS, assertWithinBytes, byteLength, countAgainstLimit, sizeAgainstLimit } from "./limits.js";
import { briefSize } from "./format.js";
import { decodeTimeCursor, encodeCursor, validateLine, validateLink, validateText } from "./validation.js";

/** The db/ functions objectives are read and written through, on `db`. */
function objectivesDatabase(db: Queryable) {
  return {
    insertObjective: bindQuery(db, insertObjective),
    countActiveObjectives: bindQuery(db, countActiveObjectives),
    lockGuildChat: bindQuery(db, lockGuildChat),
    insertUserGroupMessage: bindQuery(db, insertUserGroupMessage),
    getObjective: bindQuery(db, getObjective),
    lockObjective: bindQuery(db, lockObjective),
    listObjectives: bindQuery(db, listObjectives),
    listObjectivesByIds: bindQuery(db, listObjectivesByIds),
    updateObjective: bindQuery(db, updateObjective),
    listBriefEntries: bindQuery(db, listBriefEntries),
    insertBriefEntry: bindQuery(db, insertBriefEntry),
    updateBriefEntryText: bindQuery(db, updateBriefEntryText),
    deleteBriefEntry: bindQuery(db, deleteBriefEntry),
    insertSpecRevision: bindQuery(db, insertSpecRevision),
    pruneSpecRevisions: bindQuery(db, pruneSpecRevisions),
    listSpecRevisions: bindQuery(db, listSpecRevisions),
    groupMessageExists: bindQuery(db, groupMessageExists),
    lockWaitedRequest: bindQuery(db, lockWaitedRequest),
    insertObjectiveActivity: bindQuery(db, insertObjectiveActivity),
    listObjectiveActivity: bindQuery(db, listObjectiveActivity),
    listObjectiveMessages: bindQuery(db, listObjectiveMessages),
    linkObjectiveRun: bindQuery(db, linkObjectiveRun),
    listObjectiveRuns: bindQuery(db, listObjectiveRuns),
    listRunObjectives: bindQuery(db, listRunObjectives),
  };
}

export type ObjectivesDatabase = ReturnType<typeof objectivesDatabase>;

/** The guilds' streams, where each change to an objective is published once it is committed. */
export type ObjectiveEvents = {
  publish(guildId: string, event: "guild.objectives.changed", data: ObjectivesChanged): Promise<void>;
};

/**
 * Where a write to an objective comes from: who writes, the run and the tool call when a run
 * writes, the reason given in the writer's words, and the seq of the chat message cited as its
 * cause. The platform supplies all but the last two.
 */
export type ObjectiveOrigin = {
  writer: ObjectiveWriter;
  runId: string | null;
  toolCallId: string | null;
  reason: string;
  source: number | null;
};

/** An objective about to be opened in a guild: its text, its people, and its first brief entry when it has one. */
export type ObjectiveDraft = {
  orgId: string;
  guildId: string;
  title: string;
  summary: string;
  brief: string | null;
  spec: string;
  agent: ObjectiveAgent;
  operator: ObjectiveOperator | null;
};

/**
 * What a write did: the objective as it is after it, the activity entry it appended, null when
 * the objective already held what was written, and the size of each part it changed against its limit.
 */
export type ObjectiveWriteOutcome = {
  objective: ObjectiveRow;
  entry: NewObjectiveActivity | null;
  sizes: string[];
};

/** When an objective is opened, and the message its entries cite when opening it posts one. */
type Opening = { now: Date; cite?: (key: ObjectiveKey) => Promise<number> };

/** The message that posts a new objective's brief: who writes it, and who it is tagged to. */
export type BriefMessage = Omit<NewUserGroupMessage, "guildId" | "objectiveId" | "replyToSeq" | "answerToRequestId">;

/** An objective opened with the message that posted its brief. */
export type OpenedWithMessage = { objective: ObjectiveRow; message: GroupMessageRow };

/** A page of an objective's activity, and the cursor of the page after it. */
export type ActivityPage = { entries: ObjectiveActivityRow[]; next: string | null };

/** The objectives a page keeps: those in `states`, those `agentId` is in charge of, before the cursor `before`. */
export type ObjectivePageFilter = { states?: readonly ObjectiveRow["state"][]; agentId?: string; before?: string };

/** A page of a guild's objectives, and the cursor of the page after it. */
export type ObjectivePage = { objectives: ObjectiveRow[]; next: string | null };

/** The rows a write locks, in the order it locks them: the request it makes the objective wait on, then the objective. */
type WriteLocks = { key: ObjectiveKey; requestId: string | null };

/** The rows a write holds locked: the objective, and the request when it locked one that exists. */
type Locked = { objective: ObjectiveRow; request: WaitedRequestRow | null };

/** Who makes a write, and when. */
type WriteStamp = { writer: ObjectiveWriter; now: Date };

/** What a write changes: the values of its activity entry and the sizes it answers with; null when it changes nothing. */
type Applied = { values: ObjectiveActivityValues; sizes: string[] } | null;

/** One write's change, made on the transaction that holds its locks. */
type Apply = (tx: ObjectivesDatabase, locked: Locked, now: Date) => Promise<Applied>;

/** The values of a `brief_changed` entry. */
function briefValues(
  action: "add" | "edit" | "remove",
  entryId: string,
  before: string | null,
  after: string | null,
): ObjectiveActivityValues {
  return { kind: "brief_changed", action, entry_id: entryId, before, after };
}

/** The spec text as it is stored: as written, within the spec's limit. `current` is the live text. */
function validateSpec(text: string, current: string): string {
  assertWithinBytes("spec", { now: byteLength(current), would: byteLength(validateText("spec", text)) }, OBJECTIVE_LIMITS.specBytes);
  return text;
}

/**
 * The objectives of guilds. Each write changes the objective and appends its activity entry in one
 * transaction, under the objective's row lock, and is published on the guild's stream as
 * `guild.objectives.changed` once it is committed. A write that changes nothing writes nothing.
 */
export class Objectives {
  constructor(
    readonly db: ObjectivesDatabase,
    private readonly transaction: Transaction<ObjectivesDatabase>,
    private readonly events: ObjectiveEvents,
  ) {}

  /** The guild's objective; 404 when it has none with that id. */
  async get(key: ObjectiveKey): Promise<ObjectiveRow> {
    const objective = await this.db.getObjective(key);
    if (objective === null) {
      throw new ObjectiveError(404, "objective not found");
    }
    return objective;
  }

  /**
   * A page of the objective's activity, newest first: at most `limit` entries before the cursor
   * `before`, and the cursor that reads the page after it, null on the last.
   */
  async activityPage(objectiveId: string, before: string | undefined, limit: number): Promise<ActivityPage> {
    const [at, id] = before === undefined ? [] : decodeTimeCursor("activity_before", before, 2);
    const bound = at === undefined || id === undefined ? null : { at, id, sameInstant: false };
    const rows = await this.db.listObjectiveActivity(objectiveId, { before: bound, limit: limit + 1 });
    const entries = rows.slice(0, limit);
    const last = entries.at(-1);
    return { entries, next: rows.length > limit && last ? encodeCursor([last.created_at, last.id]) : null };
  }

  /**
   * A page of the guild's objectives that `filter` keeps, the most recently changed first: at most
   * `limit` before the cursor `before`, and the cursor that reads the page after it, null on the last.
   */
  async page(guildId: string, filter: ObjectivePageFilter, limit: number): Promise<ObjectivePage> {
    const [updatedAt, id] = filter.before === undefined ? [] : decodeTimeCursor("before", filter.before, 2);
    const rows = await this.db.listObjectives(guildId, {
      ...(filter.states ? { states: filter.states } : {}),
      ...(filter.agentId === undefined ? {} : { agentId: filter.agentId }),
      ...(updatedAt === undefined || id === undefined ? {} : { before: { updatedAt, id } }),
      limit: limit + 1,
    });
    const objectives = rows.slice(0, limit);
    const last = objectives.at(-1);
    return { objectives, next: rows.length > limit && last ? encodeCursor([last.updated_at, last.id]) : null };
  }

  /** Opens an objective from `draft`, with its `created` entry, and returns it. */
  async open(draft: ObjectiveDraft, origin: ObjectiveOrigin): Promise<ObjectiveRow> {
    const key = await this.transaction(async (tx) => {
      await this.assertSource(tx, draft.guildId, origin.source);
      return this.openIn(tx, draft, origin, { now: new Date() });
    });
    return this.published(key);
  }

  /**
   * Opens an objective from `draft` and posts its brief to the guild's chat as `message`, linked to
   * the objective, in one transaction under the guild's row lock. The brief entry and the `created`
   * entry cite the message. Returns the objective and the message, both committed; the caller
   * announces the message to the chat.
   */
  async openWithMessage(draft: ObjectiveDraft, origin: ObjectiveOrigin, message: BriefMessage): Promise<OpenedWithMessage> {
    const now = new Date();
    const opened = await this.transaction(async (tx) => {
      if (!(await tx.lockGuildChat(draft.guildId))) {
        throw new ObjectiveError(404, "guild not found");
      }
      const posted: GroupMessageRow[] = [];
      const key = await this.openIn(tx, draft, origin, {
        now,
        cite: async (opening) => {
          const row = await tx.insertUserGroupMessage({ ...message, guildId: opening.guild_id, objectiveId: opening.id }, now);
          if (row === null) {
            throw new ObjectiveError(404, "guild not found");
          }
          posted.push(row);
          return row.seq;
        },
      });
      return { key, posted };
    });
    const [row] = opened.posted;
    if (row === undefined) {
      throw new ObjectiveError(503, "the objective's message was not posted");
    }
    return { objective: await this.published(opened.key), message: row };
  }

  /**
   * Opens an objective from `draft` on a transaction the caller holds: the objective, its first
   * brief entry when the draft has one, and its `created` entry. A part past its limit is refused.
   * With `opening.cite`, the entries cite the message it posts once the objective exists; without
   * it, the source of `given`, which the caller has checked.
   */
  async openIn(tx: ObjectivesDatabase, draft: ObjectiveDraft, given: ObjectiveOrigin, opening: Opening): Promise<ObjectiveKey> {
    const { now, cite } = opening;
    const title = validateLine("title", OBJECTIVE_LIMITS.titleBytes, draft.title);
    const summary = validateLine("summary", OBJECTIVE_LIMITS.summaryBytes, draft.summary);
    const spec = validateSpec(draft.spec, "");
    const brief = draft.brief === null ? null : planBrief([], { action: "add", text: draft.brief });
    const key = { guild_id: draft.guildId, id: newId("obj") };
    await tx.insertObjective(
      {
        ...key,
        org_id: draft.orgId,
        title,
        summary,
        agent_id: draft.agent.id,
        agent_name: draft.agent.name,
        operator_user_id: draft.operator?.userId ?? null,
        operator_name: draft.operator?.name ?? null,
        spec_text: spec,
        spec_hash: specHash(spec),
        created_by: given.writer,
      },
      now,
    );
    const origin = cite ? { ...given, source: await cite(key) } : given;
    if (brief !== null) {
      await tx.insertBriefEntry(
        { id: newId("obrf"), objective_id: key.id, position: 1, text: draft.brief ?? "", source_guild_seq: origin.source, created_by: origin.writer },
        now,
      );
    }
    await this.record(tx, activityEntry({ id: key.id, org_id: draft.orgId }, origin, { kind: "created", title, summary }), now);
    return key;
  }

  /** Adds an entry to the objective's brief, replaces the text of one, or removes one. */
  async writeBrief(key: ObjectiveKey, change: BriefChange, origin: ObjectiveOrigin): Promise<ObjectiveWriteOutcome> {
    return this.write({ key, requestId: null }, origin, async (tx, { objective }, now) => {
      const plan = planBrief(await tx.listBriefEntries(objective.id), change);
      if (plan === null) {
        return null;
      }
      const sizes = [briefSize(plan.bytes, plan.entries)];
      if (plan.action === "remove") {
        await tx.deleteBriefEntry(plan.entry.id);
        return { values: briefValues("remove", plan.entry.id, plan.entry.text, null), sizes };
      }
      if (plan.action === "edit") {
        await tx.updateBriefEntryText({ id: plan.entry.id, text: plan.text }, origin.writer, now);
        return { values: briefValues("edit", plan.entry.id, plan.entry.text, plan.text), sizes };
      }
      const id = newId("obrf");
      const { position, text } = plan;
      await tx.insertBriefEntry(
        { id, objective_id: objective.id, position, text, source_guild_seq: origin.source, created_by: origin.writer },
        now,
      );
      return { values: briefValues("add", id, null, text), sizes };
    });
  }

  /** Replaces the one passage of the live spec that is `oldText` with `newText`. */
  async replaceSpecPassage(key: ObjectiveKey, oldText: string, newText: string, origin: ObjectiveOrigin): Promise<ObjectiveWriteOutcome> {
    return this.write({ key, requestId: null }, origin, (tx, { objective }, now) =>
      this.saveSpec(tx, objective, replacePassage(objective.spec_text, oldText, newText), { writer: origin.writer, now }),
    );
  }

  /**
   * Replaces the whole spec with `content`, made from `expectedVersion`. The live text again
   * changes nothing; any other text made from a version that is not the live one is a 409.
   */
  async replaceSpec(key: ObjectiveKey, content: string, expectedVersion: number, origin: ObjectiveOrigin): Promise<ObjectiveWriteOutcome> {
    return this.write({ key, requestId: null }, origin, async (tx, { objective }, now) => {
      if (content !== objective.spec_text && expectedVersion !== objective.spec_version) {
        throw new ObjectiveError(
          409,
          `the spec is at version ${objective.spec_version}, not ${expectedVersion}. Read the objective again and write from version ${objective.spec_version}.`,
          "version conflict",
        );
      }
      return this.saveSpec(tx, objective, content, { writer: origin.writer, now });
    });
  }

  /** Writes `text` as the objective's spec, one version up, and keeps the text it replaces as a version. */
  private async saveSpec(
    tx: ObjectivesDatabase,
    objective: ObjectiveRow,
    text: string,
    by: WriteStamp,
  ): Promise<Applied> {
    if (text === objective.spec_text) {
      return null;
    }
    const spec = validateSpec(text, objective.spec_text);
    const version = objective.spec_version + 1;
    const { writer, now } = by;
    await tx.insertSpecRevision(objective, writer, now);
    await tx.pruneSpecRevisions(objective.id, OBJECTIVE_LIMITS.specRevisions);
    await tx.updateObjective(objective, { spec_text: spec, spec_version: version, spec_hash: specHash(spec) }, now);
    return {
      values: { kind: "spec_changed", version, bytes: byteLength(spec) },
      sizes: [sizeAgainstLimit("spec", byteLength(spec), OBJECTIVE_LIMITS.specBytes)],
    };
  }

  /** Changes the objective's title, summary, state, people, or links. */
  async update(key: ObjectiveKey, update: ObjectiveUpdate, origin: ObjectiveOrigin): Promise<ObjectiveWriteOutcome> {
    const requestId = update.waitingOn?.kind === "request" ? update.waitingOn.requestId : null;
    return this.write({ key, requestId }, origin, async (tx, { objective, request }, now) => {
      const plan = planUpdate(objective, checkedUpdate(update, objective), now);
      if (!plan.changes.length) {
        return null;
      }
      if (requestId !== null && plan.patch.waiting_request_id === requestId) {
        assertWaitable(objective, requestId, request);
      }
      await tx.updateObjective(objective, plan.patch, now);
      return { values: { kind: "updated", changes: plan.changes }, sizes: updateSizes(plan.patch) };
    });
  }

  /** Appends a `note` entry: a line worth recording that changes nothing in the objective. */
  async addNote(key: ObjectiveKey, origin: ObjectiveOrigin): Promise<ObjectiveWriteOutcome> {
    return this.write({ key, requestId: null }, origin, async () => ({ values: { kind: "note" }, sizes: [] }));
  }

  /**
   * Makes one write: locks its rows, applies the change, and appends the entry, in one
   * transaction, then publishes it. A write that changes nothing commits nothing.
   */
  private async write(locks: WriteLocks, origin: ObjectiveOrigin, apply: Apply): Promise<ObjectiveWriteOutcome> {
    const { key, requestId } = locks;
    const now = new Date();
    const written = await this.transaction(async (tx) => {
      // The request's lock is taken before the objective's, as the settlement of a request takes them.
      const request = requestId === null ? null : await tx.lockWaitedRequest(key.guild_id, requestId);
      const objective = await tx.lockObjective(key);
      if (objective === null) {
        throw new ObjectiveError(404, "objective not found");
      }
      await this.assertSource(tx, key.guild_id, origin.source);
      const applied = await apply(tx, { objective, request }, now);
      if (applied === null) {
        return null;
      }
      if (applied.values.kind === "brief_changed") {
        // A brief write changes no column of the objective, and is still a change of it.
        await tx.updateObjective(key, {}, now);
      }
      return { entry: await this.record(tx, activityEntry(objective, origin, applied.values), now), sizes: applied.sizes };
    });
    if (written === null) {
      return { objective: await this.get(key), entry: null, sizes: [] };
    }
    return { objective: await this.published(key), ...written };
  }

  /** Appends the entry of a write to the objective's activity, and links the run that wrote. */
  private async record(tx: ObjectivesDatabase, entry: NewObjectiveActivity, now: Date): Promise<NewObjectiveActivity> {
    await tx.insertObjectiveActivity(entry, now);
    if (entry.run_id !== null) {
      await tx.linkObjectiveRun(entry.objective_id, entry.run_id, now);
    }
    return entry;
  }

  /** Refuses a source that is no message of the guild's chat. */
  private async assertSource(tx: ObjectivesDatabase, guildId: string, source: number | null): Promise<void> {
    if (source !== null && !(await tx.groupMessageExists(guildId, source))) {
      throw new ObjectiveError(422, `source: this guild's chat has no message with seq ${source}`);
    }
  }

  /** The objective as it now is, published on its guild's stream as changed. */
  async published(key: ObjectiveKey): Promise<ObjectiveRow> {
    const objective = await this.get(key);
    await this.events.publish(key.guild_id, "guild.objectives.changed", { objective_id: key.id });
    return objective;
  }
}

/** The activity entry of a write to `objective` from `origin` that recorded `values`. */
function activityEntry(
  objective: Pick<ObjectiveRow, "id" | "org_id">,
  origin: ObjectiveOrigin,
  values: ObjectiveActivityValues,
): NewObjectiveActivity {
  return {
    id: newId("oact"),
    objective_id: objective.id,
    org_id: objective.org_id,
    kind: values.kind,
    values,
    reason: origin.reason,
    actor_type: origin.writer.type,
    actor_id: origin.writer.id,
    actor_name: origin.writer.name,
    run_id: origin.runId,
    tool_call_id: origin.toolCallId,
    source_guild_seq: origin.source,
  };
}

/** `update` with each text it writes checked against its limit; `objective` holds the lines it replaces. */
function checkedUpdate(update: ObjectiveUpdate, objective: ObjectiveRow): ObjectiveUpdate {
  const { title, summary, waitingOn, addLinks } = update;
  return {
    ...update,
    ...(title === undefined ? {} : { title: validateLine("title", OBJECTIVE_LIMITS.titleBytes, title, objective.title) }),
    ...(summary === undefined ? {} : { summary: validateLine("summary", OBJECTIVE_LIMITS.summaryBytes, summary, objective.summary) }),
    ...(addLinks ? { addLinks: addLinks.map(validateLink) } : {}),
    ...(waitingOn?.kind === "other"
      ? { waitingOn: { kind: "other", text: validateLine("waiting_on text", OBJECTIVE_LIMITS.waitingTextBytes, waitingOn.text) } }
      : {}),
  };
}

/** The size of each part an update changed against its limit. */
function updateSizes(patch: ReturnType<typeof planUpdate>["patch"]): string[] {
  return [
    ...(patch.title === undefined ? [] : [sizeAgainstLimit("title", byteLength(patch.title), OBJECTIVE_LIMITS.titleBytes)]),
    ...(patch.summary === undefined ? [] : [sizeAgainstLimit("summary", byteLength(patch.summary), OBJECTIVE_LIMITS.summaryBytes)]),
    ...(patch.links === undefined ? [] : [countAgainstLimit("links", patch.links.length, OBJECTIVE_LIMITS.links)]),
  ];
}

/** The objectives of guilds, read and written on `db` and published on `events`. */
export function guildObjectives(db: Queryable, events: ObjectiveEvents): Objectives {
  return new Objectives(objectivesDatabase(db), bindTransaction(db, objectivesDatabase), events);
}
