import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { agentKeys, removeInstanceMutation, stopInstanceMutation } from "./agents";
import { guildKeys } from "./guildKeys";
import { scheduleKeys } from "./scheduleKeys";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

const refreshed = [
  agentKeys.agentInstances("a_1"),
  scheduleKeys.agentSchedules("a_1"),
  guildKeys.guildSchedules("g_1"),
  agentKeys.orgMachines("o_1"),
];
const untouched = [scheduleKeys.agentSchedules("a_2"), guildKeys.guildSchedules("g_2")];

/** A client holding a fresh read of every key above. */
function warmClient(): QueryClient {
  const client = new QueryClient();
  for (const key of [...refreshed, ...untouched]) client.setQueryData(key, []);
  return client;
}

function assertRemovalRefreshed(client: QueryClient) {
  for (const key of refreshed) {
    assert.equal(client.getQueryState(key)?.isInvalidated, true, `${key.join("/")} is stale`);
  }
  for (const key of untouched) {
    assert.equal(client.getQueryState(key)?.isInvalidated, false, `${key.join("/")} stays fresh`);
  }
}

test("removing_an_instance_refreshes_its_agents_and_guilds_routines_and_no_others", async () => {
  const sent: string[] = [];
  globalThis.fetch = async (input, init) => {
    sent.push(`${init?.method} ${String(input)}`);
    return new Response(null, { status: 204 });
  };
  const client = warmClient();
  const removal = new MutationObserver(
    client,
    removeInstanceMutation(client, { guildId: "g_1", agentId: "a_1" }),
  );
  await removal.mutate("i_2");
  assert.deepEqual(sent, ["DELETE /api/agents/a_1/instances/i_2"]);
  assertRemovalRefreshed(client);
  client.clear();
});

test("a_failed_removal_refreshes_the_same_reads", async () => {
  globalThis.fetch = async () => Response.json({ error: "stop failed" }, { status: 503 });
  const client = warmClient();
  const removal = new MutationObserver(
    client,
    removeInstanceMutation(client, { guildId: "g_1", agentId: "a_1" }),
  );
  await assert.rejects(removal.mutate("i_2"));
  assertRemovalRefreshed(client);
  client.clear();
});

test("a_stop_posts_to_the_instance_and_reads_the_instances_again", async () => {
  const sent: string[] = [];
  globalThis.fetch = async (input, init) => {
    sent.push(`${init?.method} ${String(input)}`);
    return new Response(null, { status: 204 });
  };
  const client = warmClient();
  await new MutationObserver(client, stopInstanceMutation(client, "a_1")).mutate("i_2");
  assert.deepEqual(sent, ["POST /api/agents/a_1/instances/i_2/stop"]);
  assert.equal(client.getQueryState(agentKeys.agentInstances("a_1"))?.isInvalidated, true);
  client.clear();
});
