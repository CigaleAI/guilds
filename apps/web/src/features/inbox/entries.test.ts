import assert from "node:assert/strict";
import { test } from "node:test";
import type { Notifications } from "../../api/types/chat";
import { inboxRequest } from "../requests/testRequests";
import { entryGround, inboxEntries } from "./entries";

const inbox: Notifications = {
  requests: [inboxRequest("req_1")],
  issues: [
    {
      id: "issue_1",
      guild_id: "guild_2",
      guild_name: "Sales",
      agent_id: null,
      agent_name: "closer",
      run_id: null,
      kind: "api",
      severity: "high",
      status: "open",
      summary: "The model API refused the key",
      detail: "401",
      tool_name: null,
      created_at: "2026-01-01T11:00:00.000Z",
      updated_at: "2026-01-01T11:00:00.000Z",
      resolved_at: null,
      resolved_by: null,
      agent: null,
    },
  ],
  disabling: [],
  unread: [{ guild_id: "guild_1", count: 9 }],
};

test("All lists requests and issues together, newest first", () => {
  const entries = inboxEntries(inbox, "all", "all");
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["issue", "request"],
  );
});

test("Requests lists the requests only", () => {
  const entries = inboxEntries(inbox, "requests", "all");
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["request"],
  );
});

test("Issues lists the open issues only", () => {
  const entries = inboxEntries(inbox, "issues", "all");
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["issue"],
  );
});

test("an inbox not loaded yet lists nothing", () => {
  assert.deepEqual(inboxEntries(undefined, "all", "all"), []);
});

test("a request card sits on a blue wash and an issue card on a red one", () => {
  assert.equal(entryGround.request, "bg-signal-wash");
  assert.equal(entryGround.issue, "bg-alert-wash");
});

test("a severity lists the issues of that level and no request", () => {
  assert.deepEqual(
    inboxEntries(inbox, "all", "high").map((entry) => entry.kind),
    ["issue"],
  );
  assert.deepEqual(inboxEntries(inbox, "all", "blocking"), []);
  assert.deepEqual(inboxEntries(inbox, "requests", "high"), []);
});
