import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../../../api/client";
import {
  INSTANCE_REMOVED_CLOSE_CODE,
  listedEvent,
  startFailure,
  viewSessionBadge,
  viewSessionReducer,
  type ViewSession,
  type ViewSessionEvent,
} from "./viewSession";

const PRIMARY = "agent_1";
const SECOND = "inst_2";

/** The view after each event in turn. */
function after(session: ViewSession, ...events: ViewSessionEvent[]): ViewSession {
  return events.reduce(viewSessionReducer, session);
}

const live: ViewSession = { kind: "live", instanceId: SECOND, nonce: 7 };

test("a view is live only once its socket opens", () => {
  const started = after({ kind: "starting", instanceId: SECOND }, { type: "started", nonce: 7 });
  assert.deepEqual(started, { kind: "connecting", instanceId: SECOND, nonce: 7 });
  assert.equal(viewSessionBadge(started).label, "Connecting");
  assert.deepEqual(after(started, { type: "opened", nonce: 7 }), live);
  assert.equal(viewSessionBadge(live).label, "Live");
});

test("a socket's close or error disconnects the view, with its reason when it gives one", () => {
  const closed = after(live, {
    type: "closed",
    nonce: 7,
    code: 1006,
    reason: "machine stopped",
  });
  assert.deepEqual(closed, {
    kind: "disconnected",
    instanceId: SECOND,
    nonce: 7,
    reason: "machine stopped",
  });
  assert.equal(viewSessionBadge(closed).label, "Disconnected");
  const errored = after(live, { type: "closed", nonce: 7, code: null, reason: "" });
  assert.equal(errored.kind, "disconnected");
  assert.equal(errored.kind === "disconnected" && errored.reason, null);
  const connecting: ViewSession = { kind: "connecting", instanceId: SECOND, nonce: 7 };
  assert.equal(
    after(connecting, { type: "closed", nonce: 7, code: 1000, reason: "" }).kind,
    "disconnected",
  );
});

test("a close of an earlier socket leaves the view as it is", () => {
  assert.equal(after(live, { type: "closed", nonce: 6, code: 1006, reason: "" }), live);
  assert.equal(after(live, { type: "opened", nonce: 6 }), live);
});

test("the server's removal close marks the view's instance removed, after an error too", () => {
  const removal: ViewSessionEvent = {
    type: "closed",
    nonce: 7,
    code: INSTANCE_REMOVED_CLOSE_CODE,
    reason: "instance removed",
  };
  assert.deepEqual(after(live, removal), { kind: "removed", instanceId: SECOND });
  assert.deepEqual(after(live, { type: "closed", nonce: 7, code: null, reason: "" }, removal), {
    kind: "removed",
    instanceId: SECOND,
  });
  assert.equal(viewSessionBadge({ kind: "removed", instanceId: SECOND }).label, "Instance removed");
});

test("a reconnect starts the view again on the same instance", () => {
  const disconnected = after(live, { type: "closed", nonce: 7, code: 1006, reason: "" });
  const reconnecting = after(
    disconnected,
    { type: "listed", instanceIds: [PRIMARY, SECOND] },
    {
      type: "start",
    },
  );
  assert.deepEqual(reconnecting, { kind: "starting", instanceId: SECOND });
  assert.deepEqual(after(reconnecting, { type: "started", nonce: 8 }), {
    kind: "connecting",
    instanceId: SECOND,
    nonce: 8,
  });
});

test("an instance missing from a refetch is removed, with no fallback to the primary", () => {
  const removed = after(live, { type: "listed", instanceIds: [PRIMARY] });
  assert.deepEqual(removed, { kind: "removed", instanceId: SECOND });
  assert.equal(after(removed, { type: "start" }), removed, "a reconnect does not leave it");
  assert.equal(after(removed, { type: "listed", instanceIds: [PRIMARY] }), removed);
  const idle: ViewSession = { kind: "idle", instanceId: SECOND };
  assert.deepEqual(after(idle, { type: "listed", instanceIds: [PRIMARY] }), {
    kind: "removed",
    instanceId: SECOND,
  });
});

test("a recreated instance at the same ordinal has a new id, so the view stays removed", () => {
  const disconnected = after(live, { type: "closed", nonce: 7, code: 1006, reason: "" });
  const removed = after(disconnected, { type: "listed", instanceIds: [PRIMARY, "inst_2b"] });
  assert.deepEqual(removed, { kind: "removed", instanceId: SECOND });
  assert.equal(after(removed, { type: "listed", instanceIds: [PRIMARY, "inst_2b"] }), removed);
});

test("a browser view closed without a code is removed once its instance is listed as removing", () => {
  const disconnected = after(live, { type: "closed", nonce: 7, code: null, reason: "" });
  assert.equal(viewSessionBadge(disconnected).label, "Disconnected");
  const listing = [
    { id: PRIMARY, state: "ready" },
    { id: SECOND, state: "removing" },
  ];
  assert.deepEqual(listedEvent(listing), { type: "listed", instanceIds: [PRIMARY] });
  const removed = after(disconnected, listedEvent(listing));
  assert.deepEqual(removed, { kind: "removed", instanceId: SECOND });
  assert.equal(viewSessionBadge(removed).label, "Instance removed");
  const kept = [
    { id: PRIMARY, state: "ready" },
    { id: SECOND, state: "moving" },
  ];
  assert.equal(
    after(disconnected, listedEvent(kept)),
    disconnected,
    "only a removal ends the view",
  );
});

test("a listing that still holds the view's instance changes nothing", () => {
  assert.equal(after(live, { type: "listed", instanceIds: [PRIMARY, SECOND] }), live);
});

test("a start refused with 404 marks the instance removed; another refusal fails", () => {
  const starting: ViewSession = { kind: "starting", instanceId: SECOND };
  assert.deepEqual(after(starting, startFailure(new ApiError(404, "instance not found"), "x")), {
    kind: "removed",
    instanceId: SECOND,
  });
  assert.deepEqual(after(starting, startFailure(new ApiError(503, ""), "Could not start.")), {
    kind: "failed",
    instanceId: SECOND,
    detail: "Could not start.",
  });
});

test("an explicit pick connects to the picked instance", () => {
  const removed: ViewSession = { kind: "removed", instanceId: SECOND };
  assert.deepEqual(after(removed, { type: "picked", instanceId: "inst_2b" }), {
    kind: "starting",
    instanceId: "inst_2b",
  });
  assert.deepEqual(after(live, { type: "picked", instanceId: PRIMARY }), {
    kind: "starting",
    instanceId: PRIMARY,
  });
  assert.deepEqual(
    after({ kind: "idle", instanceId: PRIMARY }, { type: "picked", instanceId: SECOND }),
    { kind: "idle", instanceId: SECOND },
    "a tab not started yet waits to be started on its pick",
  );
});
