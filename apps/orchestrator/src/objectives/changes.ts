import { createHash } from "node:crypto";
import type { ObjectiveBriefEntryRow, ObjectivePatch, ObjectiveRow, WaitedRequestRow } from "../db/objectives.js";
import { stamp } from "../db/pg.js";
import { OBJECTIVE_STATES_BEFORE_BLOCKED, type ObjectiveFieldChange, type ObjectiveLink } from "../db/schema/index.js";
import { ObjectiveError } from "./errors.js";
import { OBJECTIVE_LIMITS, assertWithinBytes, assertWithinCount, byteLength } from "./limits.js";
import { isActiveState, validateText, type ObjectiveState } from "./validation.js";

/** What a blocked objective waits on: a request asked for it, an agent of its guild, or something else in one line. */
export type WaitingOn =
  | { kind: "request"; requestId: string }
  | { kind: "agent"; agentId: string; agentName: string }
  | { kind: "other"; text: string };

/** An agent of the objective's guild, as an objective names it. */
export type ObjectiveAgent = { id: string; name: string };

/** An operator of the objective's guild, as an objective names them. */
export type ObjectiveOperator = { userId: string; name: string };

/**
 * A change to an objective's title, summary, state, people, or links, each part checked. A part
 * left out stays as it is; `operator` null clears the operator.
 */
export type ObjectiveUpdate = {
  title?: string;
  summary?: string;
  state?: ObjectiveState;
  waitingOn?: WaitingOn;
  agent?: ObjectiveAgent;
  operator?: ObjectiveOperator | null;
  addLinks?: ObjectiveLink[];
  removeLinks?: string[];
};

/** What an update writes: the columns it changes, and each changed field with its value before and after. */
export type PlannedUpdate = { patch: ObjectivePatch; changes: ObjectiveFieldChange[] };

const UNCHANGED: PlannedUpdate = { patch: {}, changes: [] };

/** The hash an objective keeps of its spec text. */
export function specHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** What the objective waits on, in one line; null when it waits on nothing. */
export function describeWaiting(
  objective: Pick<ObjectiveRow, "waiting_kind" | "waiting_request_id" | "waiting_agent_name" | "waiting_text">,
): string | null {
  if (objective.waiting_kind === "request") {
    return `request ${objective.waiting_request_id ?? "(deleted)"}`;
  }
  if (objective.waiting_kind === "agent") {
    return `agent ${objective.waiting_agent_name ?? ""}`.trim();
  }
  return objective.waiting_kind === "other" ? objective.waiting_text : null;
}

/** The waiting columns as `waitingOn` sets them; every one it does not name is null. */
function waitingColumns(waitingOn: WaitingOn): ObjectivePatch {
  return {
    waiting_kind: waitingOn.kind,
    waiting_request_id: waitingOn.kind === "request" ? waitingOn.requestId : null,
    waiting_agent_id: waitingOn.kind === "agent" ? waitingOn.agentId : null,
    waiting_agent_name: waitingOn.kind === "agent" ? waitingOn.agentName : null,
    waiting_text: waitingOn.kind === "other" ? waitingOn.text : null,
  };
}

const NO_WAIT: ObjectivePatch = {
  state_before_blocked: null,
  waiting_kind: null,
  waiting_request_id: null,
  waiting_agent_id: null,
  waiting_agent_name: null,
  waiting_text: null,
};

/** The change of one text field: nothing when the update leaves it out or repeats it. */
function planLine(objective: ObjectiveRow, field: "title" | "summary", after: string | undefined): PlannedUpdate {
  const before = objective[field];
  if (after === undefined || after === before) {
    return UNCHANGED;
  }
  return { patch: { [field]: after }, changes: [{ field, before, after }] };
}

/** The change of the agent in charge: nothing when the update leaves it out or names the one it has. */
function planAgent(objective: ObjectiveRow, agent: ObjectiveAgent | undefined): PlannedUpdate {
  if (agent === undefined || agent.id === objective.agent_id) {
    return UNCHANGED;
  }
  return {
    patch: { agent_id: agent.id, agent_name: agent.name },
    changes: [{ field: "agent", before: objective.agent_name, after: agent.name }],
  };
}

/** The change of the operator, null to clear them: nothing when the update leaves it out or names the one it has. */
function planOperator(objective: ObjectiveRow, operator: ObjectiveOperator | null | undefined): PlannedUpdate {
  const userId = operator?.userId ?? null;
  if (operator === undefined || userId === objective.operator_user_id) {
    return UNCHANGED;
  }
  const name = operator?.name ?? null;
  return {
    patch: { operator_user_id: userId, operator_name: name },
    changes: [{ field: "operator", before: objective.operator_name, after: name }],
  };
}

function linkText(link: ObjectiveLink): string {
  return `${link.label} ${link.url}`;
}

/**
 * The change of the links: each URL to remove leaves, then each link to add joins, or gives its
 * label to the link that already has its URL. A list past the limit is refused.
 */
function planLinks(objective: ObjectiveRow, update: ObjectiveUpdate): PlannedUpdate {
  const removed = new Set(update.removeLinks ?? []);
  const links = objective.links.filter((link) => !removed.has(link.url));
  const changes: ObjectiveFieldChange[] = objective.links
    .filter((link) => removed.has(link.url))
    .map((link) => ({ field: "link", before: linkText(link), after: null }));
  for (const added of update.addLinks ?? []) {
    const at = links.findIndex((link) => link.url === added.url);
    const held = links[at];
    if (held?.label === added.label) {
      continue;
    }
    changes.push({ field: "link", before: held ? linkText(held) : null, after: linkText(added) });
    links.splice(at < 0 ? links.length : at, held ? 1 : 0, added);
  }
  if (!changes.length) {
    return UNCHANGED;
  }
  assertWithinCount(
    "links",
    { now: objective.links.length, would: links.length },
    OBJECTIVE_LIMITS.links,
    "Remove the links that no longer matter",
  );
  return { patch: { links }, changes };
}

/** The change of an objective that stays or becomes blocked: it names what it waits on, and keeps the state it returns to. */
function planBlocked(objective: ObjectiveRow, waitingOn: WaitingOn | undefined): PlannedUpdate {
  const before = describeWaiting(objective);
  if (objective.state === "blocked") {
    const after = waitingOn ? describeWaiting(waitingColumnsOf(waitingOn)) : before;
    return waitingOn === undefined || after === before
      ? UNCHANGED
      : { patch: waitingColumns(waitingOn), changes: [{ field: "waiting_on", before, after }] };
  }
  const returnsTo = OBJECTIVE_STATES_BEFORE_BLOCKED.find((state) => state === objective.state);
  if (returnsTo === undefined) {
    throw new ObjectiveError(422, `only an active objective can be blocked; this one is ${objective.state}`);
  }
  if (waitingOn === undefined) {
    throw new ObjectiveError(422, "blocked requires waiting_on: the request, the agent, or the thing the objective waits on");
  }
  return {
    patch: { state: "blocked", state_before_blocked: returnsTo, ...waitingColumns(waitingOn) },
    changes: [
      { field: "state", before: objective.state, after: "blocked" },
      { field: "waiting_on", before: null, after: describeWaiting(waitingColumnsOf(waitingOn)) },
    ],
  };
}

/** The waiting columns of `waitingOn`, as `describeWaiting` reads them. */
function waitingColumnsOf(waitingOn: WaitingOn): Parameters<typeof describeWaiting>[0] {
  return {
    waiting_kind: waitingOn.kind,
    waiting_request_id: waitingOn.kind === "request" ? waitingOn.requestId : null,
    waiting_agent_name: waitingOn.kind === "agent" ? waitingOn.agentName : null,
    waiting_text: waitingOn.kind === "other" ? waitingOn.text : null,
  };
}

/** Whether an objective in `state` is over. */
function isClosed(state: ObjectiveState): boolean {
  return !isActiveState(state);
}

/**
 * The change of the state and of what the objective waits on. Any state follows any other, except
 * that only an active objective is blocked; a state other than `blocked` clears the wait.
 */
function planState(objective: ObjectiveRow, update: ObjectiveUpdate, now: Date): PlannedUpdate {
  const target = update.state ?? objective.state;
  if (target === "blocked") {
    return planBlocked(objective, update.waitingOn);
  }
  if (update.waitingOn !== undefined) {
    throw new ObjectiveError(422, "waiting_on goes with the state blocked: set state to blocked with it");
  }
  if (target === objective.state) {
    return UNCHANGED;
  }
  const changes: ObjectiveFieldChange[] = [{ field: "state", before: objective.state, after: target }];
  const patch: ObjectivePatch = { state: target };
  if (objective.state === "blocked") {
    Object.assign(patch, NO_WAIT);
    changes.push({ field: "waiting_on", before: describeWaiting(objective), after: null });
  }
  if (isClosed(target) !== isClosed(objective.state)) {
    patch.closed_at = isClosed(target) ? stamp(now) : null;
  }
  return { patch, changes };
}

/** What `update` writes to `objective` at `now`; no change when the objective already holds it. */
export function planUpdate(objective: ObjectiveRow, update: ObjectiveUpdate, now: Date): PlannedUpdate {
  const parts = [
    planLine(objective, "title", update.title),
    planLine(objective, "summary", update.summary),
    planState(objective, update, now),
    planAgent(objective, update.agent),
    planOperator(objective, update.operator),
    planLinks(objective, update),
  ];
  return {
    patch: Object.assign({}, ...parts.map((part) => part.patch)),
    changes: parts.flatMap((part) => part.changes),
  };
}

/**
 * Refuses a wait on a request the objective cannot wait on: one the guild does not have, one that
 * is settled, or one whose question is not linked to the objective. `request` is the row read under
 * its lock, null when the guild has none with `requestId`.
 */
export function assertWaitable(objective: ObjectiveRow, requestId: string, request: WaitedRequestRow | null): void {
  if (request === null) {
    throw new ObjectiveError(422, `waiting_on: this guild has no request ${requestId}`);
  }
  if (request.state !== "open") {
    throw new ObjectiveError(422, `waiting_on: request ${requestId} is ${request.state}; an objective waits on an open request`);
  }
  if (request.objective_id !== objective.id) {
    throw new ObjectiveError(
      422,
      `waiting_on: the question of request ${requestId} is not linked to this objective; ask it with objective_id set to ${objective.id}`,
    );
  }
}

/** A brief entry as a change to the brief reads it. */
export type BriefEntry = Pick<ObjectiveBriefEntryRow, "id" | "position" | "text">;

/** A write to an objective's brief: an entry added, the text of one replaced, or one removed. */
export type BriefChange =
  | { action: "add"; text: string }
  | { action: "edit"; entryId: string; text: string }
  | { action: "remove"; entryId: string };

/**
 * What a change makes of a brief: the entry it adds at `position`, edits, or removes, and the
 * bytes and the entries the brief then holds.
 */
export type PlannedBrief = { bytes: number; entries: number } & (
  | { action: "add"; position: number; text: string }
  | { action: "edit"; entry: BriefEntry; text: string }
  | { action: "remove"; entry: BriefEntry }
);

function briefBytes(entries: readonly BriefEntry[]): number {
  return entries.reduce((total, entry) => total + byteLength(entry.text), 0);
}

/** A brief entry's text as it is stored: as written, with something in it, and within an entry's limit. */
function briefText(text: string, current: string): string {
  if (!validateText("brief entry", text).trim()) {
    throw new ObjectiveError(422, "a brief entry needs text");
  }
  assertWithinBytes(
    "brief entry",
    { now: byteLength(current), would: byteLength(text) },
    OBJECTIVE_LIMITS.briefEntryBytes,
    "the entry, or move its detail to the spec,",
  );
  return text;
}

/** Refuses a brief that a write would take past its size. */
function assertBriefFits(entries: readonly BriefEntry[], would: number): void {
  assertWithinBytes(
    "brief",
    { now: briefBytes(entries), would },
    OBJECTIVE_LIMITS.briefBytes,
    "the brief: merge entries, or move detail to the spec,",
  );
}

/** What adding an entry with `text` makes of a brief of `entries`, within the brief's limits. */
function planBriefAdd(entries: readonly BriefEntry[], text: string): PlannedBrief {
  const written = briefText(text, "");
  assertWithinCount(
    "brief entries",
    { now: entries.length, would: entries.length + 1 },
    OBJECTIVE_LIMITS.briefEntries,
    "Merge entries of the brief",
  );
  const bytes = briefBytes(entries) + byteLength(written);
  assertBriefFits(entries, bytes);
  const position = Math.max(0, ...entries.map((entry) => entry.position)) + 1;
  return { action: "add", position, text: written, bytes, entries: entries.length + 1 };
}

/**
 * What `change` makes of a brief of `entries`; null when an edit repeats the entry's text. An
 * entry the brief does not hold is a 404, and a brief past a limit is refused.
 */
export function planBrief(entries: readonly BriefEntry[], change: BriefChange): PlannedBrief | null {
  if (change.action === "add") {
    return planBriefAdd(entries, change.text);
  }
  const entry = entries.find((candidate) => candidate.id === change.entryId);
  if (entry === undefined) {
    throw new ObjectiveError(404, `brief entry ${change.entryId} not found`);
  }
  const others = entries.filter((candidate) => candidate !== entry);
  if (change.action === "remove") {
    return { action: "remove", entry, bytes: briefBytes(others), entries: others.length };
  }
  if (change.text === entry.text) {
    return null;
  }
  const text = briefText(change.text, entry.text);
  const bytes = briefBytes(others) + byteLength(text);
  assertBriefFits(entries, bytes);
  return { action: "edit", entry, text, bytes, entries: entries.length };
}

/** How a passage replacement reads the live spec: the text with the passage replaced once. */
export function replacePassage(spec: string, oldText: string, newText: string): string {
  if (!oldText) {
    throw new ObjectiveError(422, "old_text is required: the passage of the spec to replace");
  }
  const occurrences = spec.split(oldText).length - 1;
  if (occurrences === 0) {
    throw new ObjectiveError(422, "old_text occurs 0 times in the spec; it must occur exactly once. Read the objective again and copy the passage as it is.");
  }
  if (occurrences > 1) {
    throw new ObjectiveError(422, `old_text occurs ${occurrences} times in the spec; it must occur exactly once. Give a longer passage.`);
  }
  const at = spec.indexOf(oldText);
  return spec.slice(0, at) + newText + spec.slice(at + oldText.length);
}
