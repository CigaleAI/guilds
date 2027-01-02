import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import type { OperatorRequest } from "../types/requests";
import { chatKeys } from "./chat";
import { requestKeys, showRequest, withRequest } from "./requests";

function request(id: string, fields: Partial<OperatorRequest> = {}): OperatorRequest {
  return {
    id,
    guild_id: "g1",
    state: "open",
    agent_id: "a1",
    agent_name: "scout",
    recipient_user_id: "u1",
    recipient_name: "Ada",
    needs_assignment: false,
    question: "Which source?",
    question_seq: 4,
    question_in_chat: true,
    answer: null,
    answer_seq: null,
    closed_by_user_id: null,
    closed_by_name: null,
    objective_id: null,
    objective_title: null,
    created_at: "2026-01-01T10:00:00.000Z",
    closed_at: null,
    ...fields,
  };
}

test("a changed request takes the place of the cached one, and a new one joins in the order asked", () => {
  const first = request("r1");
  const second = request("r2", { created_at: "2026-01-01T11:00:00.000Z", question_seq: 9 });
  const answered = request("r1", { state: "answered", answer: "The filing" });
  assert.deepEqual(withRequest([first, second], answered), [answered, second]);
  assert.deepEqual(withRequest([second], first), [first, second]);
  assert.deepEqual(withRequest([], first), [first]);
});

test("showing a request updates its guild's loaded requests and re-reads the inbox", () => {
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  client.setQueryData(requestKeys.guildRequests("g1"), [request("r1")]);
  client.setQueryData(chatKeys.notifications, { issues: [], disabling: [], requests: [], unread: [] });
  const answered = request("r1", { state: "answered" });
  showRequest(client, answered);
  assert.deepEqual(client.getQueryData(requestKeys.guildRequests("g1")), [answered]);
  assert.equal(client.getQueryState(chatKeys.notifications)?.isInvalidated, true);

  showRequest(client, request("r9", { guild_id: "g2" }));
  assert.equal(
    client.getQueryData(requestKeys.guildRequests("g2")),
    undefined,
    "a guild whose requests were never read stays unread",
  );
  client.clear();
});
