import assert from "node:assert/strict";
import { after, test } from "node:test";
import { buildApp } from "../../src/app.js";
import { listConfigChanges } from "../../src/db/config-changes.js";
import { storeMcpToolListing } from "../../src/db/mcp.js";
import { getOrgToolResultMaxBytes } from "../../src/db/tool-result-limits.js";
import { insertMember, insertOrg } from "../../src/db/orgs.js";
import { insertUser } from "../../src/db/users.js";
import { NotesStore } from "../../src/notes/store.js";
import { agentSchedules } from "../../src/schedules/service.js";
import { agentScripts } from "../../src/scripts/catalog.js";
import { OBJECTIVE_TOOLS } from "../../src/seed/catalog.js";
import { connect } from "../../src/seed/connect.js";
import { HEX_MASTER_KEY, tempDir } from "../helpers/env.js";
import { templatesRoot } from "../helpers/fixtures.js";
import { limitedPolicy } from "../helpers/policy.js";
import { createIsolatedDatabase, dropIsolatedDatabase, uniqueDbName } from "../helpers/postgres.js";

const dbName = uniqueDbName("agent_platform_tool_result_limits");
const JSON_HEADERS = { "content-type": "application/json" };
const HOME = { "X-Guilds-User": "user_operator", "X-Guilds-Org": "org_home" };
const KB = 1024;
/** The tools whose cap is fixed, as the limits view lists them: the objective tools, at the highest cap. */
const FIXED = OBJECTIVE_TOOLS.map((name) => ({ catalog_kind: "native_tool", catalog_id: name, max_bytes: 256 * KB }));

after(async () => {
  await dropIsolatedDatabase(dbName);
});

test("an organisation's owners and admins set its tool result limit and a limit per tool and connector, under its policy's ceiling", { timeout: 60_000 }, async () => {
  process.env.SECRETS_MASTER_KEY = HEX_MASTER_KEY;
  const database = await connect(await createIsolatedDatabase(dbName));
  const notes = new NotesStore(tempDir("guilds-tool-result-limits-notes-"), templatesRoot());
  await notes.ensureSystemPrompt();
  const db = database.pool;
  const ceiling = { maxToolResultBytes: 128 * KB };
  const app = await buildApp(database, {
    db,
    notes,
    scripts: agentScripts(db),
    schedules: agentSchedules(db),
    policy: limitedPolicy(ceiling),
    masterKey: Buffer.from(HEX_MASTER_KEY, "hex"),
  });
  const now = new Date();
  const member = await insertUser(db, { userId: "user_member", name: "member", image: null, email: "member@example.com" }, now);
  await insertMember(db, { org_id: "org_home", user_id: String(member.id), role: "member" }, now);
  const MEMBER = { "X-Guilds-User": String(member.id), "X-Guilds-Org": "org_home" };
  const other = await insertUser(db, { userId: "user_other", name: "other", image: null, email: "other@example.com" }, now);
  await insertOrg(db, { orgId: "org_other", name: "other team", slug: "other-team", userId: String(other.id) }, now);
  const OTHER = { "X-Guilds-User": String(other.id), "X-Guilds-Org": "org_other" };

  const patchOrg = (headers: Record<string, string>, payload: object) =>
    app.inject({ method: "PATCH", url: "/api/orgs/org_home", headers: { ...headers, ...JSON_HEADERS }, payload });
  const list = (headers: Record<string, string>, org = "org_home") =>
    app.inject({ method: "GET", url: `/api/orgs/${org}/tool-result-limits`, headers });
  const put = (headers: Record<string, string>, entry: string, maxBytes: unknown, org = "org_home") =>
    app.inject({
      method: "PUT",
      url: `/api/orgs/${org}/tool-result-limits/${entry}`,
      headers: { ...headers, ...JSON_HEADERS },
      payload: { max_bytes: maxBytes },
    });
  const remove = (headers: Record<string, string>, entry: string) =>
    app.inject({ method: "DELETE", url: `/api/orgs/org_home/tool-result-limits/${entry}`, headers });

  try {
    // The organisation's own limit, on its settings route.
    const org = await app.inject({ method: "GET", url: "/api/orgs/org_home", headers: HOME });
    assert.equal(org.json().tool_result_max_bytes, 64 * KB, "an organisation starts at 64 KB");
    assert.deepEqual((await list(MEMBER)).json(), { default: 64 * KB, limits: [], fixed: FIXED }, "a member reads the limits");
    for (const refused of [64 * KB - 1, 256 * KB + 1, 100_000.5]) {
      const answer = await patchOrg(HOME, { tool_result_max_bytes: refused });
      assert.equal(answer.statusCode, 422, `${refused}: ${answer.body}`);
      assert.match(answer.json().detail, /from 65536 to 262144/);
    }
    const overPolicy = await patchOrg(HOME, { tool_result_max_bytes: 256 * KB });
    assert.equal(overPolicy.statusCode, 409, overPolicy.body);
    assert.equal(overPolicy.json().detail, "instance limit reached: tool result bytes");
    assert.equal((await patchOrg(MEMBER, { tool_result_max_bytes: 128 * KB })).statusCode, 404, "a member changes no limit");
    const raised = await patchOrg(HOME, { tool_result_max_bytes: 128 * KB });
    assert.equal(raised.statusCode, 200, raised.body);
    assert.equal(raised.json().tool_result_max_bytes, 128 * KB);
    assert.equal((await patchOrg(HOME, { name: "Home" })).json().tool_result_max_bytes, 128 * KB, "a change that names no limit keeps it");
    assert.equal((await patchOrg(HOME, { tool_result_max_bytes: 128 * KB })).statusCode, 200);
    assert.equal(await getOrgToolResultMaxBytes(db, "org_home"), 128 * KB, "a generation reads the limit the route set");
    assert.equal(await getOrgToolResultMaxBytes(db, "org_missing"), null);
    const orgChanges = await listConfigChanges(db, "org_home", { kind: "tool_result_limit", id: "org_home" });
    assert.deepEqual(
      orgChanges.map((change) => [change.operation, change.summary, change.actor.id]),
      [["update", "Set the tool result limit to 128 KB", "user_operator"]],
      "a change is logged once, and a write that changes nothing logs nothing",
    );

    // A native tool the binding catalog holds: from 64 KB up.
    assert.equal((await put(MEMBER, "native_tool/note_get", 96 * KB)).statusCode, 404);
    assert.equal((await put(OTHER, "native_tool/note_get", 96 * KB)).statusCode, 404, "another organisation's limits answer as if they did not exist");
    assert.equal((await list(OTHER)).statusCode, 404);
    for (const unusable of ["native_tool/browse", "native_tool/report_issue", "native_tool/no_such_tool", "script/weekly_report", "mcp/mcp_missing", "mcp_tool/notion_missing"]) {
      const answer = await put(HOME, unusable, 96 * KB);
      assert.equal(answer.statusCode, 404, `${unusable}: ${answer.body}`);
    }
    const underNative = await put(HOME, "native_tool/note_get", 32 * KB);
    assert.equal(underNative.statusCode, 422, underNative.body);
    assert.match(underNative.json().detail, /max_bytes must be a whole number from 65536 to 262144/);
    assert.equal((await put(HOME, "native_tool/note_get", "96")).statusCode, 422);
    const overCeiling = await put(HOME, "native_tool/note_get", 200 * KB);
    assert.equal(overCeiling.statusCode, 409, overCeiling.body);
    assert.equal(overCeiling.json().detail, "instance limit reached: tool result bytes");
    const native = await put(HOME, "native_tool/note_get", 96 * KB);
    assert.equal(native.statusCode, 200, native.body);
    assert.deepEqual(native.json(), { catalog_kind: "native_tool", catalog_id: "note_get", max_bytes: 96 * KB });

    // A connector and one of its tools: down to 4 KB.
    const created = await app.inject({
      method: "POST",
      url: "/api/orgs/org_home/mcp/servers",
      headers: { ...HOME, ...JSON_HEADERS },
      payload: { slug: "crm", url: "https://mcp.crm.example/mcp", auth: "token" },
    });
    assert.equal(created.statusCode, 201, created.body);
    const crmId = String(created.json().id);
    await db.query(
      `INSERT INTO mcp_connections (id, mcp_server_id, owner_scope, owner_id, status, settings, account_hint, ciphertext, nonce, created_at, updated_at, rotated_at)
       VALUES ('conn_crm', $1, 'org', 'org_home', 'connected', '{}', 'acme', '\\x00', '\\x00', now(), now(), now())`,
      [crmId],
    );
    const listing = {
      tools: [{ remote_name: "search", namespaced_name: "crm_search", description: "Search", input_schema: { type: "object" as const } }],
      startOff: null,
    };
    await storeMcpToolListing(db, "conn_crm", listing, now);
    assert.equal((await put(OTHER, `mcp/${crmId}`, 8 * KB, "org_other")).statusCode, 404, "a connector another organisation owns is not one it can use");
    assert.equal((await put(OTHER, "mcp_tool/crm_search", 8 * KB, "org_other")).statusCode, 404);
    const underConnector = await put(HOME, `mcp/${crmId}`, 4 * KB - 1);
    assert.equal(underConnector.statusCode, 422, underConnector.body);
    assert.match(underConnector.json().detail, /from 4096 to 262144/);
    assert.equal((await put(HOME, `mcp/${crmId}`, 4 * KB)).statusCode, 200);
    assert.equal((await put(HOME, "mcp_tool/crm_search", 16 * KB)).statusCode, 200);
    assert.equal((await put(HOME, "mcp_tool/crm_search", 8 * KB)).statusCode, 200);
    assert.equal((await put(HOME, "mcp_tool/crm_search", 8 * KB)).statusCode, 200);
    assert.deepEqual((await list(MEMBER)).json(), {
      default: 128 * KB,
      limits: [
        { catalog_kind: "mcp", catalog_id: crmId, max_bytes: 4 * KB },
        { catalog_kind: "mcp_tool", catalog_id: "crm_search", max_bytes: 8 * KB },
        { catalog_kind: "native_tool", catalog_id: "note_get", max_bytes: 96 * KB },
      ],
      fixed: FIXED,
    });
    const stored = await db.query<{ catalog_id: string; mcp_server_id: string | null; updated_by_id: string; updated_by_name: string }>(
      "SELECT catalog_id, mcp_server_id, updated_by_id, updated_by_name FROM org_tool_result_limits ORDER BY catalog_id",
    );
    assert.deepEqual(stored.rows, [
      { catalog_id: "crm_search", mcp_server_id: crmId, updated_by_id: "user_operator", updated_by_name: "operator" },
      { catalog_id: crmId, mcp_server_id: crmId, updated_by_id: "user_operator", updated_by_name: "operator" },
      { catalog_id: "note_get", mcp_server_id: null, updated_by_id: "user_operator", updated_by_name: "operator" },
    ].sort((a, b) => (a.catalog_id < b.catalog_id ? -1 : 1)));
    const toolChanges = await listConfigChanges(db, "org_home", { kind: "tool_result_limit", id: "crm_search" });
    assert.deepEqual(
      toolChanges.map((change) => [change.operation, change.summary]).reverse(),
      [
        ["create", "Set the tool result limit of tool crm_search to 16 KB"],
        ["update", "Set the tool result limit of tool crm_search to 8 KB"],
      ],
    );

    // A connector's tools listed again keep their limits.
    await storeMcpToolListing(db, "conn_crm", listing, new Date());
    assert.equal((await list(HOME)).json().limits.length, 3);

    // Use default removes a limit.
    assert.equal((await remove(MEMBER, "native_tool/note_get")).statusCode, 404);
    assert.equal((await remove(HOME, "native_tool/note_get")).statusCode, 204);
    assert.equal((await remove(HOME, "native_tool/note_get")).statusCode, 404, "a limit that is not set is not found");
    assert.equal((await remove(HOME, "script/weekly_report")).statusCode, 404);
    const nativeChanges = await listConfigChanges(db, "org_home", { kind: "tool_result_limit", id: "note_get" });
    assert.deepEqual(
      nativeChanges.map((change) => [change.operation, change.summary]).reverse(),
      [
        ["create", "Set the tool result limit of tool note_get to 96 KB"],
        ["delete", "Removed the tool result limit of tool note_get"],
      ],
    );

    // A lower ceiling from the policy refuses a value it allowed before.
    ceiling.maxToolResultBytes = 64 * KB;
    assert.equal((await put(HOME, "native_tool/note_find", 96 * KB)).statusCode, 409);
    assert.equal((await put(HOME, "native_tool/note_find", 64 * KB)).statusCode, 200);

    // Removing a connector removes its limit and its tools'.
    const gone = await app.inject({ method: "DELETE", url: `/api/orgs/org_home/mcp/servers/${crmId}`, headers: HOME });
    assert.equal(gone.statusCode, 204, gone.body);
    assert.deepEqual((await list(HOME)).json().limits, [{ catalog_kind: "native_tool", catalog_id: "note_find", max_bytes: 64 * KB }]);
  } finally {
    await app.close();
    await database.close();
  }
});
