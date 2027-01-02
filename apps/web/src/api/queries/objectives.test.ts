import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import type { ObjectiveDetail } from "../types/objectives";
import { chatKeys } from "./chat";
import { objectiveKeys, rereadObjectives, showObjective } from "./objectives";
import { requestKeys } from "./requests";

const one = { guild_id: "g1", id: "obj_1" };
const other = { guild_id: "g1", id: "obj_2" };

function objective(fields: Partial<ObjectiveDetail> = {}): ObjectiveDetail {
  return {
    ...one,
    title: "Ship the export",
    summary: "CSV export of every table",
    state: "open",
    state_before_blocked: null,
    waiting_on: null,
    agent: { id: "a1", name: "scout" },
    operator: null,
    links: [],
    spec_version: 1,
    spec_bytes: 0,
    created_by: { type: "user", id: "u1", name: "Ada" },
    created_at: "2026-01-01T10:00:00.000Z",
    updated_at: "2026-01-01T10:00:00.000Z",
    closed_at: null,
    spec: "",
    brief: [],
    revisions: [],
    limits: {
      title_bytes: 120,
      summary_bytes: 200,
      brief_entries: 20,
      brief_entry_bytes: 2048,
      brief_bytes: 8192,
      spec_bytes: 32768,
      spec_revisions: 50,
      links: 20,
      link_label_bytes: 80,
      link_url_bytes: 300,
      reason_bytes: 200,
      waiting_text_bytes: 200,
    },
    ...fields,
  };
}

/** A client whose queries never fetch, holding every read a guild's objectives have. */
function cachedClient(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  client.setQueryData(objectiveKeys.objectiveList("g1", "active"), { objectives: [] });
  client.setQueryData(objectiveKeys.objectiveList("g2", "active"), { objectives: [] });
  for (const key of [one, other]) {
    client.setQueryData(objectiveKeys.objectiveDetail(key), objective(key));
    client.setQueryData(objectiveKeys.timeline(key, "all"), { pages: [], pageParams: [] });
    client.setQueryData(objectiveKeys.objectiveRuns(key), []);
  }
  client.setQueryData(objectiveKeys.runObjectives("r_1"), []);
  client.setQueryData(requestKeys.guildRequests("g1"), []);
  client.setQueryData(chatKeys.notifications, { issues: [], disabling: [], requests: [], unread: [] });
  return client;
}

function isStale(client: QueryClient, queryKey: readonly unknown[]): boolean {
  return client.getQueryState(queryKey)?.isInvalidated === true;
}

test("showing an objective replaces the cached one and re-reads its guild's lists, its timeline and its runs", () => {
  const client = cachedClient();
  const changed = objective({ state: "done" });
  showObjective(client, changed);
  assert.deepEqual(client.getQueryData(objectiveKeys.objectiveDetail(one)), changed);
  assert.equal(isStale(client, objectiveKeys.objectiveDetail(one)), false);
  assert.equal(isStale(client, objectiveKeys.objectiveList("g1", "active")), true);
  assert.equal(isStale(client, objectiveKeys.timeline(one, "all")), true);
  assert.equal(isStale(client, objectiveKeys.objectiveRuns(one)), true);
  assert.equal(isStale(client, objectiveKeys.objectiveDetail(other)), false);
  assert.equal(isStale(client, objectiveKeys.objectiveList("g2", "active")), false);
  client.clear();
});

test("a change that names an objective re-reads it, the guild's lists, and what names an objective by title", () => {
  const client = cachedClient();
  rereadObjectives(client, "g1", { objective_id: "obj_1" });
  assert.equal(isStale(client, objectiveKeys.objectiveDetail(one)), true);
  assert.equal(isStale(client, objectiveKeys.timeline(one, "all")), true);
  assert.equal(isStale(client, objectiveKeys.objectiveRuns(one)), true);
  assert.equal(isStale(client, objectiveKeys.objectiveList("g1", "active")), true);
  assert.equal(isStale(client, objectiveKeys.objectiveDetail(other)), false);
  assert.equal(isStale(client, objectiveKeys.objectiveList("g2", "active")), false);
  assert.equal(isStale(client, requestKeys.guildRequests("g1")), true);
  assert.equal(isStale(client, chatKeys.notifications), true);
  assert.equal(isStale(client, objectiveKeys.runObjectives("r_1")), true);
  client.clear();
});

test("a change that names no objective re-reads every objective of the guild", () => {
  const client = cachedClient();
  rereadObjectives(client, "g1", {});
  assert.equal(isStale(client, objectiveKeys.objectiveDetail(one)), true);
  assert.equal(isStale(client, objectiveKeys.objectiveDetail(other)), true);
  assert.equal(isStale(client, objectiveKeys.objectiveList("g1", "active")), true);
  assert.equal(isStale(client, objectiveKeys.objectiveList("g2", "active")), false);
  client.clear();
});
