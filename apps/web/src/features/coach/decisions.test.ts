import assert from "node:assert/strict";
import { test } from "node:test";
import { connectionLabel, isTurnReady, loginStanding, type RequestStanding } from "./decisions";

const requests = (...states: RequestStanding["state"][]) => states.map((state) => ({ state }));

test("a turn is ready once one request is decided and none is open or sending", () => {
  assert.equal(isTurnReady(requests("decided", "decided")), true);
  assert.equal(isTurnReady(requests("decided", "open")), false);
  assert.equal(isTurnReady(requests("decided", "sending")), false);
});

test("a replaced request neither makes a turn ready nor holds it", () => {
  assert.equal(isTurnReady([]), false);
  assert.equal(isTurnReady(requests("replaced")), false);
  assert.equal(isTurnReady(requests("replaced", "decided")), true);
  assert.equal(isTurnReady(requests("replaced", "open")), false);
});

test("a login request is open until answered, and only a grant is accepted", () => {
  assert.deepEqual(loginStanding(null), { state: "open", outcome: null });
  assert.deepEqual(loginStanding("granted"), { state: "decided", outcome: { accepted: true } });
  for (const answer of ["declined", "withdrawn", "expired"] as const) {
    assert.deepEqual(
      loginStanding(answer),
      { state: "decided", outcome: { accepted: false } },
      answer,
    );
  }
});

test("a login is named by its server and account", () => {
  assert.equal(connectionLabel({ server: { display_name: "X" }, account_hint: "ada" }), "X · ada");
  assert.equal(connectionLabel({}), "this login");
});
