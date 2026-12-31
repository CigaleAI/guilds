import assert from "node:assert/strict";
import { after, test } from "node:test";
import { buildApp } from "../../src/app.js";
import { connect } from "../../src/seed/connect.js";
import { generationLoop } from "../../src/generation/index.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { ExportSandboxes } from "../helpers/live.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";
import { insertUser } from "../../src/db/users.js";
import { insertMember } from "../../src/db/orgs.js";
import { insertIssue } from "../../src/db/issues.js";
import { mcpPool } from "../../src/mcp/pool.js";

const OWNER = {
  "X-Guilds-User": "user_operator",
  "X-Guilds-Org": "org_home",
};

const dbName = uniqueDbName("agent_platform_notifications");

after(async () => {
  await dropIsolatedDatabase(dbName);
});

test("an operator's inbox holds open issues and unread counts from the guilds they operate, and no tags", { timeout: 60_000 }, async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const databaseUrl = await createIsolatedDatabase(dbName);
  const database = await connect(databaseUrl);
  const notes = new NotesStore(tempDir("guilds-notifications-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const db = database.pool;
  const workspaceRoot = tempDir("guilds-notifications-workspaces-");
  const generation = generationLoop(db, {
    mcp: mcpPool(db),
    notes,
    workspaceRoot,
    harnessMcpUrl: "http://127.0.0.1:8090",
    sandboxes: new ExportSandboxes(workspaceRoot),
  });
  const app = await buildApp(database, {
    db,
    notes,
    scripts: agentScripts(db),
    schedules: agentSchedules(db),
    generation,
  });

  const teammate = await insertUser(db, {
      userId: "user_teammate_inbox",
      name: "teammate-inbox",
      image: null,
      email: "teammate-inbox@example.com",
    }, new Date());
  await insertMember(
    db,
    { org_id: "org_home", user_id: String(teammate.id), role: "member" },
    new Date(),
  );
  const bystander = await insertUser(db, {
      userId: "user_bystander_inbox",
      name: "bystander-inbox",
      image: null,
      email: "bystander-inbox@example.com",
    }, new Date());
  await insertMember(
    db,
    { org_id: "org_home", user_id: String(bystander.id), role: "member" },
    new Date(),
  );
  const TEAMMATE = { "X-Guilds-User": String(teammate.id), "X-Guilds-Org": "org_home" };
  const BYSTANDER = { "X-Guilds-User": String(bystander.id), "X-Guilds-Org": "org_home" };
  const json = { "content-type": "application/json" };
  const inbox = async (headers: Record<string, string>) => {
    const response = await app.inject({ method: "GET", url: "/api/notifications", headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json() as {
      issues: Array<{ id: string; guild_name: string; summary: string }>;
      requests: Array<{ id: string }>;
      unread: Array<{ guild_id: string; count: number }>;
    };
  };

  try {
    const created = await app.inject({
      method: "POST",
      url: "/api/guilds",
      headers: { ...OWNER, ...json },
      payload: { name: "watch-room", visibility: "org" },
    });
    assert.equal(created.statusCode, 201);
    const guildId = String(created.json().id);
    const added = await app.inject({
      method: "PUT",
      url: `/api/guilds/${guildId}/operators/${String(teammate.id)}`,
      headers: { ...OWNER, ...json },
      payload: { role: "operator" },
    });
    assert.equal(added.statusCode, 200, added.body);

    const post = async (content: string) => {
      const response = await app.inject({
        method: "POST",
        url: `/api/guilds/${guildId}/group-chat/messages`,
        headers: { ...OWNER, ...json },
        payload: { content },
      });
      assert.equal(response.statusCode, 202, response.body);
      return response.json() as { seq: number; tagged: string[]; tagged_user_ids: string[] };
    };

    const named = await post("@teammate-inbox can you check the feed?");
    assert.deepEqual(named.tagged, ["teammate-inbox"]);
    assert.deepEqual(named.tagged_user_ids, [String(teammate.id)]);
    const everyone = await post("@user heads-up, the digest is late");
    assert.deepEqual(everyone.tagged, ["user"]);
    assert.deepEqual([...everyone.tagged_user_ids].sort(), [String(teammate.id), "user_operator"].sort());
    const notAnOperator = await post("@bystander-inbox is not an operator here");
    assert.deepEqual(notAnOperator.tagged_user_ids, []);

    const teammateInbox = await inbox(TEAMMATE);
    assert.deepEqual(teammateInbox.requests, [], "a tag asks no request, so it lists nothing in the inbox");
    assert.deepEqual(teammateInbox.unread, [{ guild_id: guildId, count: 3 }]);
    const ownerInbox = await inbox(OWNER);
    assert.deepEqual(ownerInbox.unread, [], "posting reads your own chat");
    const bystanderInbox = await inbox(BYSTANDER);
    assert.deepEqual(
      bystanderInbox.unread,
      [{ guild_id: guildId, count: 3 }],
      "an org-visible guild counts unread for every member, operator or not",
    );

    const readFirst = await app.inject({
      method: "PUT",
      url: `/api/guilds/${guildId}/group-chat/read`,
      headers: { ...TEAMMATE, ...json },
      payload: { seen_through_seq: named.seq },
    });
    assert.equal(readFirst.statusCode, 200);
    assert.deepEqual((await inbox(TEAMMATE)).unread, [{ guild_id: guildId, count: 2 }]);
    await app.inject({
      method: "PUT",
      url: `/api/guilds/${guildId}/group-chat/read`,
      headers: { ...TEAMMATE, ...json },
      payload: { seen_through_seq: notAnOperator.seq },
    });
    assert.deepEqual((await inbox(TEAMMATE)).unread, [], "a chat read to its end is not unread");
    const retired = await app.inject({ method: "POST", url: "/api/notifications/read", headers: TEAMMATE });
    assert.equal(retired.statusCode, 404, "the inbox has no tags to mark as read");

    const issue = await insertIssue(db,
      {
        issueId: "iss_inbox",
        guildId,
        orgId: "org_home",
        agentId: null,
        agentName: "scout",
        runId: null,
        kind: "api",
        severity: "high",
        summary: "Feed login expired",
        detail: "401 from the feed API",
        toolName: "feed_fetch",
      },
      new Date(),
    );
    const withIssue = await inbox(TEAMMATE);
    assert.deepEqual(
      withIssue.issues.map((row) => [row.id, row.guild_name, row.summary]),
      [[issue.id, "watch-room", "Feed login expired"]],
    );
    assert.equal((await inbox(OWNER)).issues.length, 1);
    assert.deepEqual((await inbox(BYSTANDER)).issues, [], "only operators get a guild's issues");
    const resolved = await app.inject({
      method: "PATCH",
      url: `/api/guilds/${guildId}/issues/${String(issue.id)}`,
      headers: { ...TEAMMATE, ...json },
      payload: { status: "resolved" },
    });
    assert.equal(resolved.statusCode, 200);
    assert.deepEqual((await inbox(TEAMMATE)).issues, []);
    assert.deepEqual((await inbox(OWNER)).issues, [], "resolving clears the issue for every operator");
  } finally {
    await app.close();
    await generation.close();
    await database.close();
  }
});
