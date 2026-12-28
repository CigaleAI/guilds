import assert from "node:assert/strict";
import { test } from "node:test";
import { bindAccessReview, type AccessReview } from "../../src/studio/access.js";

const REVIEW: AccessReview = {
  title: "Change archivist's access",
  target: { agent_id: "a_1", agent_name: "archivist" },
  baseHash: "offered base",
  proposedHash: "offered proposed",
  storedIdHashes: { baseHash: "stored base", proposedHash: "stored proposed" },
  live: "live",
  proposed: "proposed",
  effects: [],
  changes: [],
  widens: false,
};

test("a request binds the rendering that gives both of its hashes", () => {
  const offered = bindAccessReview(REVIEW, { base_hash: "offered base", proposed_hash: "offered proposed" });
  assert.deepEqual(offered, { ...REVIEW, stale: false });
  const stored = bindAccessReview(REVIEW, { base_hash: "stored base", proposed_hash: "stored proposed" });
  assert.deepEqual(stored, { ...REVIEW, baseHash: "stored base", proposedHash: "stored proposed", stale: false });
});

test("a request whose hashes no one rendering gives keeps the review's own hashes and is stale", () => {
  const unbound = [
    ["stored base", "offered proposed"],
    ["offered base", "stored proposed"],
    ["offered base", "another proposed"],
    ["stored base", "another proposed"],
    ["another base", "offered proposed"],
    ["another base", "stored proposed"],
  ];
  for (const [base_hash = "", proposed_hash = ""] of unbound) {
    assert.deepEqual(bindAccessReview(REVIEW, { base_hash, proposed_hash }), { ...REVIEW, stale: true }, `${base_hash}, ${proposed_hash}`);
  }
});
