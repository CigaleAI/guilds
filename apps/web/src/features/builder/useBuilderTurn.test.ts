import assert from "node:assert/strict";
import { test } from "node:test";
import type { CoachContinuation, LoginAnswer } from "../../api/types/studio";
import {
  toolMessage,
  withCoachPage,
  type CoachPage,
  type CoachServer,
} from "../coach/coachFixtures";
import type { BuilderTurn } from "./useBuilderTurn";

const messagesPath = "/api/builder/sessions/s_1/messages";

const loginRequest = (status: LoginAnswer | null) =>
  toolMessage(
    2,
    {
      widget: "builder_connection_access",
      version: 2,
      await_operator: true,
      title: "Grant read access to Notion",
      reason: "Check the schema.",
      connection: {
        id: "conn_1",
        server: { id: "mcp_notion", slug: "notion", display_name: "Notion" },
        owner_scope: "org",
        account_hint: null,
        status: "connected",
      },
    },
    status && {
      notion_access: { version: 2, status, decided_by_user_id: null, decided_at: null },
    },
  );

type ShownTurn = {
  page: CoachPage;
  turn: () => BuilderTurn;
  /** Sets the answer the server keeps on the login request. */
  keepAnswer: (status: LoginAnswer | null) => void;
  /** Makes the server fail to answer with the conversation, until an answer is kept. */
  failReads: () => void;
  sent: CoachContinuation[];
};

/** Opens a Builder turn that waits on one login, over the query the workspace reads it from. */
function withLoginTurn(check: (shown: ShownTurn) => Promise<void>): Promise<void> {
  const replies: CoachServer["replies"] = {
    [messagesPath]: () => Response.json([loginRequest(null)]),
  };
  const shown: { turn?: BuilderTurn } = {};
  const sent: CoachContinuation[] = [];
  const send = async (message: CoachContinuation) => {
    sent.push(message);
  };
  const loadView = async () => {
    const { builderKeys, useBuilderMessages } = await import("../../api/queries/builder");
    const { useReadSinceMount } = await import("../coach/useReadSinceMount");
    const { useBuilderTurn } = await import("./useBuilderTurn");
    return () => {
      const messages = useBuilderMessages("s_1", false);
      const conversation = {
        messages: messages.data ?? [],
        loaded: useReadSinceMount(builderKeys.builderMessages("s_1")),
      };
      shown.turn = useBuilderTurn("s_1", conversation, true, send);
      return null;
    };
  };
  return withCoachPage({ replies, held: new Set() }, loadView, (page) =>
    check({
      page,
      turn: () => {
        assert.ok(shown.turn);
        return shown.turn;
      },
      keepAnswer: (status) => {
        replies[messagesPath] = () => Response.json([loginRequest(status)]);
      },
      failReads: () => {
        replies[messagesPath] = () => Response.json({}, { status: 500 });
      },
      sent,
    }),
  );
}

test("a login decided while the page was closed waits for Continue when the cache still shows it open", () =>
  withLoginTurn(async ({ page, turn, keepAnswer, sent }) => {
    await page.reopen(() => keepAnswer("declined"));
    assert.deepEqual(sent, []);
    assert.equal(turn().ready, true);

    await page.settle(() => turn().carryOn());
    assert.deepEqual(sent, [{ continuation: true }]);
  }));

test("the last open login answered on the page carries the coach on once", () =>
  withLoginTurn(async ({ page, turn, keepAnswer, sent }) => {
    assert.equal(turn().ready, false);
    keepAnswer("granted");
    await page.settle(() => turn().answerLogin(2, true));
    assert.deepEqual(sent, [{ continuation: true }]);
    await page.settle();
    assert.deepEqual(sent, [{ continuation: true }]);
  }));

test("a login decided while the page was closed waits for Continue after a refresh", () =>
  withLoginTurn(async ({ page, turn, keepAnswer, sent }) => {
    await page.reopen(() => keepAnswer("declined"));
    await page.settle(() => page.client.invalidateQueries());
    assert.deepEqual(sent, []);
    assert.equal(turn().ready, true);

    await page.settle(() => turn().carryOn());
    assert.deepEqual(sent, [{ continuation: true }]);
  }));

test("a login decided elsewhere waits for Continue when the conversation was not read since the page opened", () =>
  withLoginTurn(async ({ page, turn, keepAnswer, failReads, sent }) => {
    await page.reopen(failReads);
    await page.settle(() => page.client.invalidateQueries());
    assert.equal(turn().ready, false);

    keepAnswer("declined");
    await page.settle(() => page.client.invalidateQueries());
    assert.deepEqual(sent, []);
    assert.equal(turn().ready, true);

    await page.settle(() => turn().carryOn());
    assert.deepEqual(sent, [{ continuation: true }]);
  }));

test("an open login read again after a failed read carries the coach on once when it is answered", () =>
  withLoginTurn(async ({ page, turn, keepAnswer, failReads, sent }) => {
    await page.reopen(failReads);
    keepAnswer(null);
    await page.settle(() => page.client.invalidateQueries());

    keepAnswer("granted");
    await page.settle(() => turn().answerLogin(2, true));
    assert.deepEqual(sent, [{ continuation: true }]);
    await page.settle(() => page.client.invalidateQueries());
    assert.deepEqual(sent, [{ continuation: true }]);
  }));

test("an open login answered on a page just reopened carries the coach on once", () =>
  withLoginTurn(async ({ page, turn, keepAnswer, sent }) => {
    await page.reopen(() => {});
    keepAnswer("granted");
    await page.settle(() => turn().answerLogin(2, true));
    assert.deepEqual(sent, [{ continuation: true }]);
    await page.settle(() => page.client.invalidateQueries());
    assert.deepEqual(sent, [{ continuation: true }]);
  }));
