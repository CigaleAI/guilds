import assert from "node:assert/strict";
import { test } from "node:test";
import { isRedirect } from "@tanstack/react-router";
import type { JsonObject } from "../api/wire";
import { router } from "./router";

function tableSearch(search: JsonObject) {
  const validate = router.routesById["/tables/$collectionId"].options.validateSearch;
  if (typeof validate !== "function") throw new TypeError("the table route validates its search");
  return validate(search);
}

function agentSearch(search: JsonObject) {
  const validate = router.routesById["/guilds/$guildId/agents/$agentId"].options.validateSearch;
  if (typeof validate !== "function") throw new TypeError("the agent route validates its search");
  return validate(search);
}

function chatSearch(search: JsonObject) {
  const validate = router.routesById["/guilds/$guildId/"].options.validateSearch;
  if (typeof validate !== "function") throw new TypeError("the chat route validates its search");
  return validate(search);
}

function objectivesSearch(search: JsonObject) {
  const validate = router.routesById["/guilds/$guildId/objectives"].options.validateSearch;
  if (typeof validate !== "function") {
    throw new TypeError("the objectives route validates its search");
  }
  return validate(search);
}

test("the group chat opens at a message, at a request, or with an objective in the composer", () => {
  assert.deepEqual(chatSearch({ seq: "4" }), { seq: 4 });
  assert.deepEqual(chatSearch({ request: "r1" }), { request: "r1" });
  assert.deepEqual(chatSearch({ objective: "o1" }), { objective: "o1" });
  assert.deepEqual(chatSearch({ objective: "", seq: "x" }), {});
});

test("the Objectives tab lists what its search names, the active objectives without it", () => {
  assert.deepEqual(objectivesSearch({ show: "closed" }), { show: "closed" });
  assert.deepEqual(objectivesSearch({ show: "in_review" }), { show: "in_review" });
  assert.deepEqual(objectivesSearch({ show: "active" }), {});
  assert.deepEqual(objectivesSearch({ show: "everything" }), {});
  assert.deepEqual(objectivesSearch({}), {});
});

test("an objective has a page of its own under the guild", () => {
  assert.equal(
    router.matchRoutes("/guilds/g1/objectives/o1").at(-1)?.routeId,
    "/guilds/$guildId/objectives/$objectiveId",
  );
});

test("a table opens on a tab its search names, the records tab left out", () => {
  assert.deepEqual(tableSearch({ tab: "columns" }), { tab: "columns" });
  assert.deepEqual(tableSearch({ tab: "access" }), { tab: "access" });
  assert.deepEqual(tableSearch({ tab: "records" }), {});
});

test("a table's search without a known tab names none", () => {
  assert.deepEqual(tableSearch({ tab: "rows" }), {});
  assert.deepEqual(tableSearch({ tab: 2 }), {});
  assert.deepEqual(tableSearch({}), {});
});

test("an agent's chat opens a run on the step its search names", () => {
  assert.deepEqual(agentSearch({ run: "r1", call: "c1" }), { run: "r1", call: "c1" });
  assert.deepEqual(agentSearch({ run: "r1", seq: "4" }), { run: "r1", seq: 4 });
  assert.deepEqual(agentSearch({ run: "r1", call: "", seq: "-1" }), { run: "r1" });
  assert.deepEqual(agentSearch({ run: "r1", seq: "1.5" }), { run: "r1" });
});

test("a step without a run opens nothing", () => {
  assert.deepEqual(agentSearch({ call: "c1", seq: 4 }), {});
  assert.deepEqual(agentSearch({ run: "", call: "c1" }), {});
});

test("a guild's prompt map has its own tab, outside State", () => {
  const matches = router.matchRoutes("/guilds/g1/prompts");
  assert.deepEqual(
    matches.map((match) => match.routeId),
    ["__root__", "/guilds/$guildId", "/guilds/$guildId/prompts"],
  );
});

test("the prompt map's old State address redirects to the tab, replacing itself", () => {
  const { beforeLoad } = router.routesById["/guilds/$guildId/state/prompts"].options;
  if (typeof beforeLoad !== "function") throw new TypeError("the old address redirects");
  assert.throws(
    () => beforeLoad({ params: { guildId: "g1" } } as Parameters<typeof beforeLoad>[0]),
    (thrown: unknown) => {
      assert.ok(isRedirect(thrown));
      const { to, params, replace } = thrown.options;
      assert.deepEqual(
        { to, params, replace },
        {
          to: "/guilds/$guildId/prompts",
          params: { guildId: "g1" },
          replace: true,
        },
      );
      return true;
    },
  );
});

test('the session history drawer opens on true, "true" or 1', () => {
  assert.deepEqual(agentSearch({ history: true }), { history: true });
  assert.deepEqual(agentSearch({ history: "true" }), { history: true });
  assert.deepEqual(agentSearch({ history: 1 }), { history: true });
  assert.deepEqual(agentSearch({ history: "yes" }), {});
  assert.deepEqual(agentSearch({ run: "r1", history: false }), { run: "r1" });
});
